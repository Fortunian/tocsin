// The CISA KEV ingester: downloads the Known Exploited Vulnerabilities JSON
// feed once per run and sets exploited=true on every advisory whose primary
// CVE is listed. A newly exploited advisory gets a new cursor, so feed
// subscribers see it again, and exploited_at = the run time, so webhook
// enqueue sends it even when the CVE is old (src/queue/enqueue.ts). exploited is never set back to false.
// This file is the KEV seam: the only code that reads the KEV feed.
//
// TCS-110: a run works only on what changed, so it stays inside the D1 limit.
// - KV `kev:entries` (CURSORS) = {v: 1, entries: {<cve>: <raw KEV entry>}}: our
//   copy of the catalog entries whose advisories are all flagged. A run probes
//   only the CVEs that are new or whose entry changed. A CVE enters it only
//   after all its rows were written, so a failed or capped write is tried again.
// - KV `kev:sweep` = {after: <cursor>}: the unflagged advisories up to this feed
//   cursor were checked against the catalog. The sweep flags an advisory that
//   was stored AFTER its CVE entered `kev:entries`. If this key is absent, the
//   run ignores `kev:entries` too and probes the whole catalog once.
// Retention: both keys are one value each, overwritten in place. The catalog
// bounds their size (about 1,800 entries, about 200 more a year), so there is
// no delete job. A lost or stale value only makes a run do more work, because
// the update is guarded by exploited = 0.
// Knobs (sources.config_json of row "kev"): feed_url, max_updates_per_run,
// batch_size, sweep_window, d1_retry_attempts, d1_retry_base_ms.
import { appendSource, canonicalJson, checked, UPSERT_SQL } from "./upsert";
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import type { IngestContext, Ingester, RunResult } from "./types";
import type { Advisory } from "../schema/advisory";

// Code fallbacks for sources.config_json of row "kev" (repo iron rule 5).
const DEFAULTS = {
  feed_url: "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
  max_updates_per_run: 500,
  // Statements per db.batch() call (TCS-110).
  batch_size: 50,
  // Unflagged advisory rows the sweep reads per run (TCS-110).
  sweep_window: 2000,
};

export const KEV_ENTRIES_KEY = "kev:entries";
export const KEV_SWEEP_KEY = "kev:sweep";

const CVE = /^CVE-\d{4}-\d{4,}$/;
// D1 allows 100 bound parameters per statement.
const CHUNK = 90;

export const KEV_SQL = {
  // idx_advisories_cve_primary. `exploited = 0` is the watermark: a flagged row is never read again.
  // The `+` takes exploited out of index choice: without sqlite_stat1 the
  // planner otherwise picks idx_advisories_exploited_cursor and scans every
  // unflagged row. No ORDER BY: that index orders ties by rowid, not id, so an
  // ORDER BY needs a temp B-tree; run() sorts the rows by (cve_primary, id).
  match: (n: number) => `SELECT id, cve_primary, doc_json FROM advisories WHERE cve_primary IN (${Array(n).fill("?").join(", ")}) AND +exploited = 0`,
  update: `UPDATE advisories SET exploited = 1, exploited_at = ?, doc_json = ?, cursor = ${UPSERT_SQL.nextCursor} WHERE id = ? AND exploited = 0`,
  // The first sweep watermark. One seek on idx_advisories_cursor.
  maxCursor: "SELECT MAX(cursor) AS m FROM advisories",
  // The unflagged advisories after the watermark, in cursor order, at most
  // sweep_window rows. Range on idx_advisories_exploited_cursor (exploited, cursor).
  sweep: "SELECT id, cve_primary, cursor FROM advisories WHERE exploited = 0 AND cursor > ? AND cve_primary IS NOT NULL ORDER BY cursor LIMIT ?",
  // The docs of the swept rows whose CVE is in the catalog. Primary key.
  // The `+` keeps idx_advisories_exploited_cursor out of index choice, as in match.
  byIds: (n: number) => `SELECT id, cve_primary, doc_json FROM advisories WHERE id IN (${Array(n).fill("?").join(", ")}) AND +exploited = 0`,
} as const;

export class KevHttpError extends Error {
  constructor(readonly status: number) {
    super(`KEV feed HTTP ${status}`);
    this.name = "KevHttpError";
  }
}

export class KevFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KevFormatError";
  }
}

// The CVE ids the feed lists. A body that is not the KEV feed shape throws:
// a broken download must never read as "nothing is exploited".
export function kevCves(body: unknown): string[] {
  const list = (body as { vulnerabilities?: unknown } | null)?.vulnerabilities;
  if (!Array.isArray(list)) throw new KevFormatError("KEV feed has no vulnerabilities list");
  const ids = new Set<string>();
  for (const v of list) {
    const id = (v as { cveID?: unknown } | null)?.cveID;
    if (typeof id === "string" && CVE.test(id)) ids.add(id);
  }
  return [...ids].sort();
}

// CVE id -> raw entry, for the same well-formed ids as kevCves.
export function kevEntries(body: unknown): Map<string, unknown> {
  const list = (body as { vulnerabilities?: unknown } | null)?.vulnerabilities;
  if (!Array.isArray(list)) throw new KevFormatError("KEV feed has no vulnerabilities list");
  const out = new Map<string, unknown>();
  for (const v of list) {
    const id = (v as { cveID?: unknown } | null)?.cveID;
    if (typeof id === "string" && CVE.test(id)) out.set(id, v);
  }
  return out;
}

interface StoredEntries {
  v: 1;
  entries: Record<string, unknown>;
}

function readEntries(raw: unknown): Record<string, unknown> {
  const e = (raw as Partial<StoredEntries> | null)?.entries;
  return e !== null && typeof e === "object" && !Array.isArray(e) ? (e as Record<string, unknown>) : {};
}

function readAfter(raw: unknown): number | null {
  const a = (raw as { after?: unknown } | null)?.after;
  return typeof a === "number" && Number.isInteger(a) && a >= 0 ? a : null;
}

// A value that is not JSON reads as absent: the run then does the full work once.
async function getJson(kv: KVNamespace, key: string): Promise<unknown> {
  try {
    return await kv.get(key, "json");
  } catch {
    return null;
  }
}

type MatchRow = { id: string; cve_primary: string; doc_json: string };

// Code-unit compare: for the ASCII CVE and advisory ids, the same order as
// SQLite's default BINARY collation.
function byCveThenId(a: MatchRow, b: MatchRow): number {
  if (a.cve_primary !== b.cve_primary) return a.cve_primary < b.cve_primary ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

async function run(ctx: IngestContext): Promise<RunResult> {
  const raw = ctx.source.config;
  const feedUrl = urlConfig(raw, "kev", "feed_url", DEFAULTS.feed_url);
  const maxUpdates = posIntConfig(raw, "kev", "max_updates_per_run", DEFAULTS.max_updates_per_run);
  const batchSize = posIntConfig(raw, "kev", "batch_size", DEFAULTS.batch_size);
  const sweepWindow = posIntConfig(raw, "kev", "sweep_window", DEFAULTS.sweep_window);
  const retry: D1RetryOptions = d1RetryConfig(raw, "kev");
  const db = ctx.env.DB;
  const kv = ctx.env.CURSORS;
  const nowIso = ctx.now().toISOString();

  const res = await ctx.fetch(feedUrl);
  if (!res.ok) throw new KevHttpError(res.status);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new KevFormatError("KEV feed is not JSON");
  }
  const catalog = kevEntries(body);

  const [storedRaw, sweepRaw] = await Promise.all([getJson(kv, KEV_ENTRIES_KEY), getJson(kv, KEV_SWEEP_KEY)]);
  let after = readAfter(sweepRaw);
  const firstSweep = after === null;
  // No watermark: the stored catalog is not trusted either (a lost sweep key
  // could otherwise skip an advisory stored in the gap), so the diff below
  // probes every catalog CVE once.
  const stored = firstSweep ? {} : readEntries(storedRaw);
  if (after === null) {
    // The sweep starts after the rows stored now; the full probe covers the rest.
    const r = await withD1Retry(() => db.prepare(KEV_SQL.maxCursor).first<{ m: number | null }>(), retry);
    after = r?.m ?? 0;
  }
  const startAfter = after;

  // New or changed entries only. An unchanged entry makes no D1 statement.
  const todo: string[] = [];
  let added = 0;
  let changed = 0;
  for (const [cve, entry] of catalog) {
    if (!Object.hasOwn(stored, cve)) added += 1;
    else if (canonicalJson(stored[cve]) !== canonicalJson(entry)) changed += 1;
    else continue;
    todo.push(cve);
  }
  todo.sort();

  const result: RunResult = { fetched: 1, upserted: 0, unchanged: 0, errors: [], deferred: 0 };
  // CVEs with a row that the cap deferred or that failed validation: not done.
  const notDone = new Set<string>();
  const deferredIds = new Set<string>();
  const attempted = new Set<string>();
  let planned = 0;

  // Builds the updates for `rows` within the per-run cap and writes them in
  // db.batch() calls of at most batchSize statements, each retried on a D1 overload.
  const flag = async (rows: MatchRow[]): Promise<number> => {
    const writes: D1PreparedStatement[] = [];
    for (const row of rows) {
      attempted.add(row.id);
      if (planned >= maxUpdates) {
        // Still exploited = 0, so a later run picks it up.
        result.deferred! += 1;
        deferredIds.add(row.id);
        notDone.add(row.cve_primary);
        continue;
      }
      const doc = JSON.parse(row.doc_json) as Advisory;
      let next: Advisory;
      try {
        next = checked({
          ...doc,
          exploited: true,
          sources: appendSource(doc.sources, { source: "kev", source_id: row.cve_primary, url: feedUrl }),
        });
      } catch (err) {
        result.errors.push(`${row.cve_primary}: ${err instanceof Error ? err.message : String(err)}`);
        notDone.add(row.cve_primary);
        continue;
      }
      planned += 1;
      writes.push(db.prepare(KEV_SQL.update).bind(nowIso, canonicalJson(next), row.id));
    }
    let changes = 0;
    for (let i = 0; i < writes.length; i += batchSize) {
      const part = writes.slice(i, i + batchSize);
      for (const w of await withD1Retry(() => db.batch(part), retry)) changes += w.meta.changes ?? 0;
    }
    result.upserted += changes;
    return changes;
  };

  const done = new Set<string>();
  let swept = 0;
  try {
    for (let i = 0; i < todo.length; i += CHUNK) {
      const chunk = todo.slice(i, i + CHUNK);
      const { results } = await withD1Retry(() => db.prepare(KEV_SQL.match(chunk.length)).bind(...chunk).all<MatchRow>(), retry);
      // The order of the old ORDER BY cve_primary, id: the cap defers the same rows.
      results.sort(byCveThenId);
      await flag(results);
      for (const cve of chunk) if (!notDone.has(cve)) done.add(cve);
    }

    // Sweep: unflagged advisories stored after the watermark whose CVE is in the catalog.
    const { results: window } = await withD1Retry(
      () => db.prepare(KEV_SQL.sweep).bind(startAfter, sweepWindow).all<{ id: string; cve_primary: string; cursor: number }>(),
      retry,
    );
    const hits = window.filter((r) => catalog.has(r.cve_primary) && !attempted.has(r.id));
    for (let i = 0; i < hits.length; i += CHUNK) {
      const ids = hits.slice(i, i + CHUNK).map((r) => r.id);
      const { results } = await withD1Retry(() => db.prepare(KEV_SQL.byIds(ids.length)).bind(...ids).all<MatchRow>(), retry);
      swept += await flag(results);
    }
    // The watermark moves to the last row read, but stops before the first row
    // that the cap deferred. A row that failed validation is in last_error.
    let next = window.length > 0 ? window[window.length - 1].cursor : startAfter;
    const held = window.find((r) => deferredIds.has(r.id));
    if (held) next = Math.min(next, held.cursor - 1);
    if (next > startAfter || firstSweep) after = Math.max(next, startAfter);
    result.incomplete = result.deferred! > 0 || window.length >= sweepWindow;
  } finally {
    // Write, then record: a CVE enters the stored catalog only when all its rows were written.
    const nextEntries: Record<string, unknown> = {};
    for (const [cve, entry] of catalog) {
      if (done.has(cve)) nextEntries[cve] = entry;
      else if (Object.hasOwn(stored, cve)) nextEntries[cve] = stored[cve];
    }
    const puts: Promise<void>[] = [];
    if (storedRaw === null || canonicalJson(nextEntries) !== canonicalJson(stored)) {
      puts.push(kv.put(KEV_ENTRIES_KEY, JSON.stringify({ v: 1, entries: nextEntries } satisfies StoredEntries)));
    }
    if (firstSweep || after !== startAfter) puts.push(kv.put(KEV_SWEEP_KEY, JSON.stringify({ after })));
    for (const p of await Promise.allSettled(puts)) {
      // A failed put never hides the run's own error. The next run repeats the work.
      if (p.status === "rejected") console.log(JSON.stringify({ lane: "ingest", source: "kev", status: "kv_put_failed", error: String(p.reason) }));
    }
  }
  result.summary = `new=${added} changed=${changed} unchanged=${catalog.size - added - changed} swept=${swept}`;
  return result;
}

export const kev: Ingester = { id: "kev", run };
