// The daily OSV coverage count (TCS-111). For each enabled OSV ecosystem that
// has a backfill row it writes two live figures to that row:
//   live_stored   distinct OSV ids stored now (backfill plus the incremental cron)
//   live_skipped  the ids the ingest leaves out on purpose: the withdrawn and
//                 MAL- ids (ticket TCS-111). It is the prefix ids (osv config
//                 skip_id_prefixes, MAL-) in OSV's current modified_id.csv, plus
//                 the withdrawn part of the backfill `skipped` count (see
//                 liveSkipped). The backfill left the withdrawn ids out
//                 (scripts/backfill/osv-import.mjs) and the incremental cron reads
//                 an id again only when OSV modifies it, so they are not stored.
// plus live_counted_at. /v1/status shows them and scripts/launch-check.sh
// cov-count compares them with OSV's id list. A count is written only when both
// the CSV read and the stored count succeed; a failed ecosystem keeps its old
// values (live_counted_at shows their age) and the job throws after the write.
import type { Env } from "../env";
import { OSV_CONFIG_SQL, readConfig } from "../ingest/osv";
import { countCsvIds } from "../ingest/osv-client";

export const BACKFILL_ECOSYSTEMS_SQL = "SELECT ecosystem, skipped FROM backfill";

// The withdrawn part of the backfill `skipped` count is that count less its
// prefix (MAL-) part. The backfill did not store the split, so the prefix part
// is taken as the prefix ids in OSV's CSV now. New MAL- reports since the
// backfill make that figure larger, so the withdrawn part comes out the same or
// smaller than the real one (floor 0): it does not hide a real gap. One known
// excess: a withdrawn id that the cron stored after OSV modified it counts here
// and in live_stored. No per-id OSV API call is needed.
export function liveSkipped(prefixIds: number, backfillSkipped: number): number {
  return prefixIds + Math.max(0, backfillSkipped - prefixIds);
}
// One OSV id counts once per ecosystem: a release doc key (`DSA-1#Debian:12/openssl`)
// and a second-package key (`GHSA-x#PyPI/foo`) count as their bare id. CROSS JOIN
// keeps the join order: idx_advisories_ecosystem_cursor for the ecosystem, then
// idx_advisory_sources_advisory_id (tests/cron/osv-coverage-count.tcs-111.test.ts).
export const LIVE_STORED_SQL =
  "SELECT COUNT(DISTINCT CASE WHEN instr(s.source_id, '#') > 0 THEN substr(s.source_id, 1, instr(s.source_id, '#') - 1) ELSE s.source_id END) AS n " +
  "FROM advisories a CROSS JOIN advisory_sources s ON s.advisory_id = a.id AND s.source = 'osv' WHERE a.ecosystem = ?1";
export const LIVE_UPDATE_SQL = "UPDATE backfill SET live_stored = ?1, live_skipped = ?2, live_counted_at = ?3 WHERE ecosystem = ?4";

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

export async function runOsvCoverageCount(env: Env, now: Date, fetchFn: typeof fetch = globalThis.fetch): Promise<{ counted: number }> {
  const db = env.DB;
  const [cfgRes, backfillRes] = await db.batch([db.prepare(OSV_CONFIG_SQL), db.prepare(BACKFILL_ECOSYSTEMS_SQL)]);
  const cfgRow = cfgRes.results[0] as { config_json: string } | undefined;
  const cfg = readConfig(cfgRow ? (JSON.parse(cfgRow.config_json) as Record<string, unknown>) : {});
  const backfillSkipped = new Map((backfillRes.results as { ecosystem: string; skipped: number | null }[]).map((r) => [r.ecosystem, r.skipped ?? 0]));
  const have = new Set(backfillSkipped.keys());
  const target = cfg.ecosystems.filter((e) => have.has(e));
  if (target.length === 0) {
    console.log(JSON.stringify({ lane: "osv-coverage", read: [], wrote: 0 }));
    return { counted: 0 };
  }

  const at = now.toISOString();
  const updates: D1PreparedStatement[] = [];
  const failed: string[] = [];
  // In sequence on purpose: one ecosystem's count at a time keeps D1 free for
  // the */10 ingest between statements (TCS-110 was a D1 overload on ingest).
  for (const eco of target) {
    try {
      const csv = await countCsvIds(fetchFn, cfg.csv_base, eco, cfg.skip_id_prefixes);
      const row = await db.prepare(LIVE_STORED_SQL).bind(eco).first<{ n: number }>();
      if (!row || typeof row.n !== "number") throw new Error("stored count returned no row");
      updates.push(db.prepare(LIVE_UPDATE_SQL).bind(row.n, liveSkipped(csv.skipped, backfillSkipped.get(eco) ?? 0), at, eco));
    } catch (err) {
      failed.push(eco);
      console.error(JSON.stringify({ lane: "osv-coverage", ecosystem: eco, err: errText(err) }));
    }
  }
  if (updates.length > 0) await db.batch(updates);
  console.log(JSON.stringify({ lane: "osv-coverage", read: target, wrote: updates.length, failed }));
  if (failed.length > 0) throw new Error(`osv-coverage: count failed for ${failed.join(", ")}`);
  return { counted: updates.length };
}
