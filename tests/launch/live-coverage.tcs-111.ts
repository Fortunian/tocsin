// Test helper (TCS-111): seeds the live coverage summary (KV coverage:live:v1)
// of a local worker, as the daily job (src/cron/osv-live-coverage.ts) writes it.
// The local worker answers every outbound fetch from fixtures, so the job
// cannot read the OSV fake itself; the tests write its result instead.
import { LIVE_COVERAGE_KEY, LIVE_STORED_SQL, type LiveCoverage } from "../../src/cron/osv-live-coverage";
import type { LocalWorker } from "./local-worker.tcs-14";

export const LIVE_AT = "2026-12-11T05:53:00.000Z";

// `stored` per ecosystem; prefix_skipped 0 unless given (live_skipped is then the backfill skipped).
export async function seedLive(w: LocalWorker, ecosystems: Record<string, { stored: number; prefix_skipped?: number }>): Promise<void> {
  const s: LiveCoverage = {
    v: 1,
    at: LIVE_AT,
    ecosystems: Object.fromEntries(Object.entries(ecosystems).map(([eco, e]) => [eco, { stored: e.stored, prefix_skipped: e.prefix_skipped ?? 0, at: LIVE_AT }])),
  };
  const kv = await w.mf.getKVNamespace("CURSORS");
  await kv.put(LIVE_COVERAGE_KEY, JSON.stringify(s));
}

// The stored counts of the worker's D1, by the job's own query.
export async function storedByJobSql(w: LocalWorker): Promise<Record<string, number>> {
  const r = await w.db.prepare(LIVE_STORED_SQL).all<{ ecosystem: string; stored: number }>();
  return Object.fromEntries(r.results.map((x) => [x.ecosystem, x.stored]));
}

// Seeds the summary from the job's query for the listed ecosystems (0 when none is stored).
export async function seedLiveFromDb(w: LocalWorker, ecosystems: string[], prefixSkipped: Record<string, number> = {}): Promise<void> {
  const stored = await storedByJobSql(w);
  await seedLive(w, Object.fromEntries(ecosystems.map((e) => [e, { stored: stored[e] ?? 0, prefix_skipped: prefixSkipped[e] ?? 0 }])));
}
