// The daily OSV coverage count. For each enabled OSV ecosystem that has a
// backfill row it reads OSV's current <eco>/modified_id.csv and writes to that row:
//   live_stored          the ids of today's CSV that are stored for the ecosystem
//                        (backfill plus the incremental cron). A stored id that
//                        OSV no longer lists does not count.
//   live_skipped         the ids of today's CSV the ingest leaves out on purpose:
//                        the prefix ids (osv config skip_id_prefixes, MAL-) plus
//                        the ids OSV marks withdrawn today. Withdrawn is known per
//                        id from one OSV API read, kept in the ledger osv_id_checks
//                        (migration 0038). The backfill `skipped` figure is not read.
//   live_missing         the ids of today's CSV that are neither stored nor skipped
//   live_missing_sample  JSON [{id, cause}] of the first missing ids in CSV order
//                        (newest first). cause: gap (OSV has a record we do not
//                        store), rejected (the ingest refuses it), not_found (OSV
//                        API 404) or unchecked (no OSV API read yet).
// plus live_counted_at. /v1/status shows them and scripts/launch-check.sh
// cov-count compares them with OSV's id list.
//
// Bounds (TCS-110 was a D1 overload on ingest): the CSV is streamed and its ids
// are read in chunks of osv.coverage.chunk_ids, one statement per chunk, each in
// withD1Retry; at most one chunk of ids is held. A missing id with no fresh
// check row gets one OSV API read, at most osv.coverage.check_max_per_ecosystem
// per ecosystem per run; a check row is used as is for osv.coverage.recheck_days.
// A count is written only when the CSV read and every chunk read succeed; a
// failed ecosystem keeps its old values (live_counted_at shows their age) and
// the job throws after the write.
import type { Env } from "../env";
import { d1RetryConfig, type D1RetryOptions, withD1Retry } from "../ingest/d1-retry";
import { normalizeOsv, OSV_CONFIG_SQL, type OsvVuln, readConfig } from "../ingest/osv";
import { countCsvIds, getVuln, OsvHttpError } from "../ingest/osv-client";

export const BACKFILL_ECOSYSTEMS_SQL = "SELECT ecosystem FROM backfill";

// Settings rows (migration 0038). The fallback is the documented code default
// when a row is missing or not a whole number at or above `min`.
export const COVERAGE_KNOBS = {
  chunk_ids: { key: "osv.coverage.chunk_ids", fallback: 1000, min: 1 },
  check_max_per_ecosystem: { key: "osv.coverage.check_max_per_ecosystem", fallback: 40, min: 0 },
  recheck_days: { key: "osv.coverage.recheck_days", fallback: 30, min: 1 },
  check_retention_days: { key: "osv.coverage.check_retention_days", fallback: 180, min: 1 },
  check_retention_batch: { key: "osv.coverage.check_retention_batch", fallback: 1000, min: 1 },
  missing_sample: { key: "osv.coverage.missing_sample", fallback: 5, min: 0 },
} as const;
type Knobs = { -readonly [K in keyof typeof COVERAGE_KNOBS]: number };
export const COVERAGE_SETTINGS_SQL = `SELECT key, value FROM settings WHERE key IN (${Object.values(COVERAGE_KNOBS)
  .map((k) => `'${k.key}'`)
  .join(", ")})`;

function readKnobs(rows: { key: string; value: string }[]): Knobs {
  const by = new Map(rows.map((r) => [r.key, r.value.trim()]));
  const out = {} as Knobs;
  for (const [name, k] of Object.entries(COVERAGE_KNOBS) as [keyof Knobs, (typeof COVERAGE_KNOBS)[keyof Knobs]][]) {
    const v = by.get(k.key);
    out[name] = v !== undefined && /^\d+$/.test(v) && Number(v) >= k.min ? Number(v) : k.fallback;
  }
  return out;
}

// One statement per chunk. ?1 a JSON array of bare OSV ids, ?2 the ecosystem.
// The driving set is the chunk (json_each). An id is stored when an osv source
// row for it, or for one of its release or second-package keys
// (`DSA-1#Debian:12/openssl`, `GHSA-x#PyPI/foo`), belongs to an advisory of the
// ecosystem. Those keys sort between `<id>#` and `<id>$` (`#` is 0x23, below
// every id character), so the range holds only that id's keys. Each EXISTS is a
// seek on the advisory_sources primary key (source, source_id), then on the
// advisories primary key; the check row is a seek on its primary key.
export const CHUNK_SQL =
  "SELECT j.value AS id, " +
  "(EXISTS (SELECT 1 FROM advisory_sources s CROSS JOIN advisories a ON a.id = s.advisory_id " +
  "WHERE s.source = 'osv' AND s.source_id = j.value AND a.ecosystem = ?2) " +
  "OR EXISTS (SELECT 1 FROM advisory_sources s CROSS JOIN advisories a ON a.id = s.advisory_id " +
  "WHERE s.source = 'osv' AND s.source_id > j.value || '#' AND s.source_id < j.value || '$' AND a.ecosystem = ?2)) AS stored, " +
  "c.outcome, c.detail, c.checked_at " +
  "FROM json_each(?1) j LEFT JOIN osv_id_checks c ON c.ecosystem = ?2 AND c.osv_id = j.value";
export const CHECK_UPSERT_SQL =
  "INSERT INTO osv_id_checks (ecosystem, osv_id, outcome, detail, checked_at) VALUES (?1, ?2, ?3, ?4, ?5) " +
  "ON CONFLICT(ecosystem, osv_id) DO UPDATE SET outcome = excluded.outcome, detail = excluded.detail, checked_at = excluded.checked_at";
// Retention (a): the check rows of ids the count read as stored. ?1 ecosystem, ?2 JSON array of ids.
export const CHECK_DELETE_STORED_SQL = "DELETE FROM osv_id_checks WHERE ecosystem = ?1 AND osv_id IN (SELECT value FROM json_each(?2))";
// Retention (b): the oldest rows past the age, at most ?2 per run.
export const CHECK_RETENTION_SQL =
  "DELETE FROM osv_id_checks WHERE rowid IN (SELECT rowid FROM osv_id_checks WHERE checked_at < ?1 ORDER BY checked_at LIMIT ?2)";
export const LIVE_UPDATE_SQL =
  "UPDATE backfill SET live_stored = ?1, live_skipped = ?2, live_missing = ?3, live_missing_sample = ?4, live_counted_at = ?5 WHERE ecosystem = ?6";

type Outcome = "withdrawn" | "gap" | "rejected" | "not_found";
const OUTCOMES: ReadonlySet<string> = new Set<Outcome>(["withdrawn", "gap", "rejected", "not_found"]);
type ChunkRow = { id: string; stored: number; outcome: string | null; detail: string | null; checked_at: string | null };

export interface EcosystemSummary {
  ecosystem: string;
  ms: number;
  statements: number;
  ids: number;
  stored: number;
  skipped: number;
  missing: number;
  checked: number;
  check_errors: number;
}

const DAY_MS = 86_400_000;

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

interface CountCtx {
  db: D1Database;
  fetchFn: typeof fetch;
  cfg: ReturnType<typeof readConfig>;
  knobs: Knobs;
  retry: D1RetryOptions;
  at: string;
  freshAfter: string;
}

async function countEcosystem(c: CountCtx, eco: string): Promise<{ update: D1PreparedStatement; storedWithRow: string[]; summary: EcosystemSummary }> {
  const started = Date.now();
  const { db, knobs, retry } = c;
  let statements = 0;
  let ids = 0;
  let stored = 0;
  let mal = 0;
  let withdrawn = 0;
  let missing = 0;
  const storedWithRow: string[] = [];
  const toCheck: string[] = [];
  // The first missing ids in CSV order. A checked id can turn out withdrawn and
  // leave the list, so it keeps missing_sample + check_max entries.
  const candidates: { id: string; cause: string }[] = [];
  const candidateCap = knobs.missing_sample + knobs.check_max_per_ecosystem;
  let chunk: string[] = [];

  const flush = async (): Promise<void> => {
    if (chunk.length === 0) return;
    const list = chunk;
    chunk = [];
    const json = JSON.stringify(list);
    statements += 1;
    const { results } = await withD1Retry(() => db.prepare(CHUNK_SQL).bind(json, eco).all<ChunkRow>(), retry);
    const byId = new Map(results.map((r) => [r.id, r]));
    for (const id of list) {
      const r = byId.get(id);
      if (!r) throw new Error(`stored count returned no row for ${id}`);
      if (r.stored) {
        stored += 1;
        if (r.outcome !== null) storedWithRow.push(id);
        continue;
      }
      const fresh = r.outcome !== null && OUTCOMES.has(r.outcome) && r.checked_at !== null && r.checked_at >= c.freshAfter;
      if (fresh && r.outcome === "withdrawn") {
        withdrawn += 1;
        continue;
      }
      missing += 1;
      if (!fresh && toCheck.length < knobs.check_max_per_ecosystem) toCheck.push(id);
      if (candidates.length < candidateCap) candidates.push({ id, cause: fresh ? (r.outcome as string) : "unchecked" });
    }
  };

  await countCsvIds(c.fetchFn, c.cfg.csv_base, eco, c.cfg.skip_id_prefixes, async (id, skip) => {
    ids += 1;
    if (skip) {
      mal += 1;
      return;
    }
    chunk.push(id);
    if (chunk.length >= knobs.chunk_ids) await flush();
  });
  await flush();

  // The check pass: one OSV API read per id, in CSV order. A 404 is an answer
  // (not_found); any other failure writes no row and the id is read next run.
  const checked = new Map<string, { outcome: Outcome; detail: string | null }>();
  let checkErrors = 0;
  for (const id of toCheck) {
    try {
      const norm = normalizeOsv((await getVuln(c.fetchFn, c.cfg.api_base, id)) as OsvVuln, c.cfg.ecosystems);
      if (!norm.ok) checked.set(id, { outcome: "rejected", detail: norm.reason });
      else checked.set(id, { outcome: norm.withdrawn ? "withdrawn" : "gap", detail: null });
    } catch (err) {
      if (err instanceof OsvHttpError && err.status === 404) {
        checked.set(id, { outcome: "not_found", detail: null });
      } else {
        checkErrors += 1;
        console.error(JSON.stringify({ lane: "osv-coverage", ecosystem: eco, step: "check", id, err: errText(err) }));
      }
    }
  }
  if (checked.size > 0) {
    const ups = [...checked].map(([id, r]) => db.prepare(CHECK_UPSERT_SQL).bind(eco, id, r.outcome, r.detail, c.at));
    statements += 1;
    await withD1Retry(() => db.batch(ups), retry);
  }
  for (const r of checked.values()) {
    if (r.outcome === "withdrawn") {
      withdrawn += 1;
      missing -= 1;
    }
  }
  const sample = candidates
    .map((x) => ({ id: x.id, cause: checked.get(x.id)?.outcome ?? x.cause }))
    .filter((x) => x.cause !== "withdrawn")
    .slice(0, knobs.missing_sample);

  const skipped = mal + withdrawn;
  return {
    update: db.prepare(LIVE_UPDATE_SQL).bind(stored, skipped, missing, JSON.stringify(sample), c.at, eco),
    storedWithRow,
    summary: { ecosystem: eco, ms: Date.now() - started, statements, ids, stored, skipped, missing, checked: checked.size, check_errors: checkErrors },
  };
}

// Retention of osv_id_checks: (a) rows of ids read as stored, (b) the oldest
// rows past check_retention_days. Returns the rows deleted.
async function pruneChecks(c: CountCtx, storedWithRow: Map<string, string[]>, now: Date): Promise<number> {
  let deleted = 0;
  for (const [eco, list] of storedWithRow) {
    for (let i = 0; i < list.length; i += c.knobs.chunk_ids) {
      const json = JSON.stringify(list.slice(i, i + c.knobs.chunk_ids));
      const r = await withD1Retry(() => c.db.prepare(CHECK_DELETE_STORED_SQL).bind(eco, json).run(), c.retry);
      deleted += r.meta.changes ?? 0;
    }
  }
  const cutoff = new Date(now.getTime() - c.knobs.check_retention_days * DAY_MS).toISOString();
  const r = await withD1Retry(() => c.db.prepare(CHECK_RETENTION_SQL).bind(cutoff, c.knobs.check_retention_batch).run(), c.retry);
  return deleted + (r.meta.changes ?? 0);
}

export async function runOsvCoverageCount(env: Env, now: Date, fetchFn: typeof fetch = globalThis.fetch): Promise<{ counted: number }> {
  const db = env.DB;
  const [cfgRes, backfillRes, settingsRes] = await db.batch([db.prepare(OSV_CONFIG_SQL), db.prepare(BACKFILL_ECOSYSTEMS_SQL), db.prepare(COVERAGE_SETTINGS_SQL)]);
  const cfgRow = cfgRes.results[0] as { config_json: string } | undefined;
  const raw = cfgRow ? (JSON.parse(cfgRow.config_json) as Record<string, unknown>) : {};
  const cfg = readConfig(raw);
  const have = new Set((backfillRes.results as { ecosystem: string }[]).map((r) => r.ecosystem));
  const target = cfg.ecosystems.filter((e) => have.has(e));
  if (target.length === 0) {
    console.log(JSON.stringify({ lane: "osv-coverage", read: [], wrote: 0 }));
    return { counted: 0 };
  }

  const at = now.toISOString();
  const knobs = readKnobs(settingsRes.results as { key: string; value: string }[]);
  const ctx: CountCtx = {
    db,
    fetchFn,
    cfg,
    knobs,
    retry: d1RetryConfig(raw, "osv"),
    at,
    freshAfter: new Date(now.getTime() - knobs.recheck_days * DAY_MS).toISOString(),
  };
  const updates: D1PreparedStatement[] = [];
  const failed: string[] = [];
  const ecosystems: EcosystemSummary[] = [];
  const storedWithRow = new Map<string, string[]>();
  // In sequence on purpose: one statement at a time keeps D1 free for the */10
  // ingest between statements (TCS-110 was a D1 overload on ingest).
  for (const eco of target) {
    try {
      const r = await countEcosystem(ctx, eco);
      updates.push(r.update);
      ecosystems.push(r.summary);
      if (r.storedWithRow.length > 0) storedWithRow.set(eco, r.storedWithRow);
    } catch (err) {
      failed.push(eco);
      console.error(JSON.stringify({ lane: "osv-coverage", ecosystem: eco, err: errText(err) }));
    }
  }
  if (updates.length > 0) await withD1Retry(() => db.batch(updates), ctx.retry);
  let checksDeleted = 0;
  let pruneError: string | undefined;
  try {
    checksDeleted = await pruneChecks(ctx, storedWithRow, now);
  } catch (err) {
    pruneError = errText(err);
    console.error(JSON.stringify({ lane: "osv-coverage", step: "retention", err: pruneError }));
  }
  console.log(JSON.stringify({ lane: "osv-coverage", read: target, wrote: updates.length, failed, ecosystems, checks_deleted: checksDeleted }));
  if (failed.length > 0) throw new Error(`osv-coverage: count failed for ${failed.join(", ")}`);
  if (pruneError !== undefined) throw new Error(`osv-coverage: check retention failed: ${pruneError}`);
  return { counted: updates.length };
}
