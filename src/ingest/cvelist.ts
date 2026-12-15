// The cvelist ingester (TCS-124): CVE 5 records of the official CVE List
// (CVEProject/cvelistV5) for the products of product_catalog. Rows are
// advisories with ecosystem "product" and component "<vendor:product>", one
// per CVE and product, source_id "<CVE>|<vendor:product>".
//
// One run:
// 1. Read the KV cursor `cursor:cvelist` = {sha, date, pending?, seeds_done?}.
// 2. No cursor (the first run): take the newest upstream commit as the cursor
//    and set sources.coverage_since to its date (only NULL is ever written).
//    No older history is read here (plan ASSUMPTIONS A3).
// 3. The seed ids of config_json (seed_cve_ids) not yet done: each one is
//    fetched once, after a PK range seek on advisory_sources that skips an id
//    already stored (dedup before the fetch).
// 4. The commits since cursor.date, oldest first, after cursor.sha. For each
//    one, its CVE record files, from pending.next; each record at that sha.
// 5. The keys of the fetched records resolve in one PRODUCT_SQL.resolveAliases
//    read per batch; only enabled catalog rows resolve.
// 6. Each doc is upserted through withD1Retry. The cursor passes a commit only
//    after all of its files are done. A cap stops the run mid-commit with
//    `pending` stored and `incomplete: true`.
// 7. A fetch or record error goes in `errors` and stops the run: the cursor
//    does not pass that commit. The D1 writes done before it stay (idempotent).
// 8. The KV cursor is written once, at the end, after the D1 writes.
//
// Knobs (sources.config_json of row "cvelist", repo iron rule 5): see
// CVELIST_DEFAULTS. Retention: the KV cursor is one value, overwritten in
// place. Its seeds_done list is bounded by seed_cve_ids.
import { NAMED_COMPARATORS } from "../check/match/index";
import { posIntConfig } from "./config";
import { SET_COVERAGE_SQL } from "./coverage";
import { commitFiles, CvelistFormatError, fetchRecord, listCommits, recordPath, recordPaths, type CommitRef } from "./cvelist-client";
import { normalizeCveRecord, recordKeys, type ResolvedProduct } from "./cvelist-normalize";
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import { PRODUCT_SQL } from "./product-catalog";
import type { IngestContext, Ingester, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";

export const CVELIST_CURSOR_KEY = "cursor:cvelist";

// Code fallbacks for sources.config_json of row "cvelist" (repo iron rule 5).
// Migration 0039 seeds the first four.
export const CVELIST_DEFAULTS = {
  // config_json key max_commits_per_tick: upstream commits read per run.
  max_commits_per_tick: 20,
  // config_json key max_records_per_tick: CVE records fetched per run.
  max_records_per_tick: 150,
  // config_json key max_writes_per_tick: advisory inserts and updates per run.
  max_writes_per_tick: 200,
  // config_json key file_pages_per_tick: pages of one commit's file list.
  file_pages_per_tick: 5,
  // config_json key commit_pages_per_tick: pages of the commit list per run.
  commit_pages_per_tick: 3,
  // config_json key commits_per_page: the per_page of the commit list.
  commits_per_page: 100,
} as const;

type CvelistConfig = { -readonly [K in keyof typeof CVELIST_DEFAULTS]: number };

export const CVELIST_SQL = {
  // The rows of one CVE: a range on the advisory_sources PK (source,
  // source_id). ?1 = "<CVE>|", ?2 = "<CVE>}" ("}" sorts right after "|").
  cveStored: "SELECT 1 AS hit FROM advisory_sources WHERE source = ?1 AND source_id >= ?2 AND source_id < ?3 LIMIT 1",
} as const;

export interface CvelistCursor {
  sha: string;
  date: string;
  // The commit after `sha` that a cap stopped in, and its next file index.
  pending?: { sha: string; next: number };
  // Seed ids already fetched (or found stored).
  seeds_done?: string[];
}

function parseCursor(raw: string | null): CvelistCursor | undefined {
  if (raw === null) return undefined;
  try {
    const c = JSON.parse(raw) as CvelistCursor;
    if (typeof c?.sha === "string" && typeof c.date === "string") return c;
  } catch {
    // A broken value is read as no cursor; the run warns.
  }
  return undefined;
}

function seedIds(raw: Record<string, unknown>, source: string): string[] {
  const v = raw.seed_cve_ids;
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && /^CVE-\d{4}-\d{4,}$/.test(x))) {
    throw new Error(`${source} config: seed_cve_ids must be an array of CVE ids`);
  }
  return v as string[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

const comparatorFor = (name: string) => (Object.hasOwn(NAMED_COMPARATORS, name) ? NAMED_COMPARATORS[name] : undefined);

interface Budget {
  records: number;
  writes: number;
}

class Run {
  readonly result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };
  // True after a cap: the run stops and says more remains.
  capped = false;
  // True after an error: the run stops.
  halted = false;

  constructor(
    readonly ctx: IngestContext,
    readonly budget: Budget,
    readonly retry: D1RetryOptions,
  ) {}

  get stopped(): boolean {
    return this.capped || this.halted;
  }

  fail(what: string, err: unknown): void {
    this.result.errors.push(`${what}: ${errorText(err)}`);
    this.halted = true;
  }

  async cveStored(cveId: string): Promise<boolean> {
    const row = await withD1Retry(
      () => this.ctx.env.DB.prepare(CVELIST_SQL.cveStored).bind(this.ctx.source.id, `${cveId}|`, `${cveId}}`).first<{ hit: number }>(),
      this.retry,
    );
    return row !== null;
  }

  // Fetches the records at `paths[from..]` while the record budget lasts.
  // Returns the fetched records; `failedAt` is the index of a fetch error.
  async fetchAll(ref: string, paths: string[], from: number): Promise<{ records: { index: number; record: unknown }[] }> {
    const records: { index: number; record: unknown }[] = [];
    for (let i = from; i < paths.length; i++) {
      if (this.budget.records <= 0) {
        this.capped = true;
        break;
      }
      try {
        const record = await fetchRecord(this.ctx.fetch, ref, paths[i]);
        this.budget.records--;
        this.result.fetched++;
        records.push({ index: i, record });
      } catch (err) {
        this.fail(`${ref.slice(0, 10)} ${paths[i]}`, err);
        break;
      }
    }
    return { records };
  }

  // One read resolves every key of the batch.
  async resolve(records: unknown[]): Promise<Map<string, ResolvedProduct>> {
    const keys = [...new Set(records.flatMap((r) => recordKeys(r)))];
    const map = new Map<string, ResolvedProduct>();
    if (keys.length === 0) return map;
    const { results } = await withD1Retry(
      () => this.ctx.env.DB.prepare(PRODUCT_SQL.resolveAliases).bind(JSON.stringify(keys)).all<ResolvedProduct & { alias: string }>(),
      this.retry,
    );
    for (const r of results) map.set(r.alias, { product_id: r.product_id, comparator: r.comparator, display_name: r.display_name });
    return map;
  }

  // Normalizes and upserts one record. Returns false when the write cap
  // stopped it before its last doc (the record is done again next run).
  async store(record: unknown, resolved: Map<string, ResolvedProduct>, label: string): Promise<boolean> {
    let n;
    try {
      n = normalizeCveRecord(record, resolved, comparatorFor);
    } catch (err) {
      this.fail(label, err);
      return false;
    }
    this.result.warnings!.push(...n.warnings);
    if (n.rejected) {
      if (await this.cveStored(n.cveId)) this.result.warnings!.push(`${n.cveId} is REJECTED upstream; its stored product rows are kept`);
      return true;
    }
    for (const d of n.docs) {
      if (this.budget.writes <= 0) {
        this.capped = true;
        return false;
      }
      try {
        const outcome = await withD1Retry(() => upsertAdvisory(this.ctx.env.DB, d.doc, d.key), this.retry);
        if (outcome === "unchanged") this.result.unchanged++;
        else {
          this.result.upserted++;
          this.budget.writes--;
        }
      } catch (err) {
        this.fail(`${label} ${d.key.source_id}`, err);
        return false;
      }
    }
    return true;
  }

  // Processes the records at `paths[from..]` of `ref`. Returns the index of
  // the first record not done (paths.length when all are done).
  async processPaths(ref: string, paths: string[], from: number): Promise<number> {
    const { records } = await this.fetchAll(ref, paths, from);
    let resolved: Map<string, ResolvedProduct>;
    try {
      resolved = await this.resolve(records.map((r) => r.record));
    } catch (err) {
      this.fail(`resolve ${ref.slice(0, 10)}`, err);
      return from;
    }
    for (const { index, record } of records) {
      if (!(await this.store(record, resolved, `${ref.slice(0, 10)} ${paths[index]}`))) return index;
    }
    return records.length === 0 ? from : records[records.length - 1].index + 1;
  }
}

async function runSeeds(run: Run, cursor: CvelistCursor, seeds: string[]): Promise<void> {
  const done = new Set(cursor.seeds_done ?? []);
  for (const id of seeds) {
    if (run.stopped) break;
    if (done.has(id)) continue;
    let stored: boolean;
    try {
      stored = await run.cveStored(id);
    } catch (err) {
      run.fail(`seed ${id}`, err);
      break;
    }
    if (!stored) {
      const next = await run.processPaths("main", [recordPath(id)], 0);
      if (next < 1) break;
    }
    done.add(id);
  }
  cursor.seeds_done = seeds.filter((s) => done.has(s));
}

async function runCommits(run: Run, cursor: CvelistCursor, cfg: CvelistConfig): Promise<CvelistCursor> {
  const { fetch: fetchFn, env } = run.ctx;
  let listed: { commits: CommitRef[]; more: boolean };
  try {
    listed = await listCommits(fetchFn, env.GITHUB_TOKEN, cursor.date, cfg.commits_per_page, cfg.commit_pages_per_tick);
  } catch (err) {
    run.fail("commit list", err);
    return cursor;
  }
  if (listed.more) {
    run.fail("commit list", new Error(`more than ${cfg.commit_pages_per_tick} pages of commits since ${cursor.date}; raise commit_pages_per_tick`));
    return cursor;
  }
  const oldestFirst = [...listed.commits].reverse();
  const at = oldestFirst.findIndex((c) => c.sha === cursor.sha);
  if (at < 0) run.result.warnings!.push(`cursor commit ${cursor.sha.slice(0, 10)} is not in the commit list since ${cursor.date}; every listed commit is read`);
  const todo = oldestFirst.slice(at + 1);

  let next: CvelistCursor = cursor;
  for (let i = 0; i < todo.length; i++) {
    const commit = todo[i];
    if (i >= cfg.max_commits_per_tick || run.stopped) {
      if (i >= cfg.max_commits_per_tick) run.capped = true;
      run.result.deferred = todo.length - i;
      break;
    }
    let paths: string[];
    try {
      const { files, more } = await commitFiles(fetchFn, env.GITHUB_TOKEN, commit.sha, cfg.file_pages_per_tick);
      if (more) run.result.warnings!.push(`commit ${commit.sha.slice(0, 10)} lists more than ${cfg.file_pages_per_tick} pages of files; the later pages are not read`);
      paths = recordPaths(files);
    } catch (err) {
      run.fail(`commit ${commit.sha.slice(0, 10)}`, err);
      break;
    }
    const from = next.pending?.sha === commit.sha ? next.pending.next : 0;
    const done = await run.processPaths(commit.sha, paths, from);
    if (done >= paths.length) {
      next = { sha: commit.sha, date: commit.date, ...(next.seeds_done ? { seeds_done: next.seeds_done } : {}) };
      continue;
    }
    next = { ...next, pending: { sha: commit.sha, next: done } };
    run.result.deferred = todo.length - i;
    break;
  }
  return next;
}

export const cvelist: Ingester = {
  id: "cvelist",
  async run(ctx: IngestContext): Promise<RunResult> {
    const { env, source } = ctx;
    const raw = source.config;
    const cfg: CvelistConfig = { ...CVELIST_DEFAULTS };
    for (const k of Object.keys(CVELIST_DEFAULTS) as (keyof CvelistConfig)[]) cfg[k] = posIntConfig(raw, source.id, k, CVELIST_DEFAULTS[k]);
    const seeds = seedIds(raw, source.id);
    const retry = d1RetryConfig(raw, source.id);
    const run = new Run(ctx, { records: cfg.max_records_per_tick, writes: cfg.max_writes_per_tick }, retry);

    const stored = await env.CURSORS.get(CVELIST_CURSOR_KEY);
    let cursor = parseCursor(stored);
    if (stored !== null && cursor === undefined) run.result.warnings!.push(`${CVELIST_CURSOR_KEY} does not parse; the run starts from the newest commit`);

    let fresh = false;
    if (cursor === undefined) {
      try {
        const { commits } = await listCommits(ctx.fetch, env.GITHUB_TOKEN, undefined, 1, 1);
        if (commits.length === 0) throw new CvelistFormatError("the commit list is empty");
        cursor = { sha: commits[0].sha, date: commits[0].date };
        fresh = true;
        await withD1Retry(() => env.DB.prepare(SET_COVERAGE_SQL).bind(commits[0].date, source.id).run(), retry);
      } catch (err) {
        run.fail("first commit", err);
        return run.result;
      }
    }

    await runSeeds(run, cursor, seeds);
    if (!run.stopped && !fresh) cursor = await runCommits(run, cursor, cfg);
    if (run.capped) run.result.incomplete = true;

    // The cursor is written last, after every D1 write of the run.
    const out = JSON.stringify(cursor);
    if (out !== stored) await env.CURSORS.put(CVELIST_CURSOR_KEY, out);
    return run.result;
  },
};
