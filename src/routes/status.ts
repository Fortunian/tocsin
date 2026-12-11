import { Hono } from "hono";
import { type LiveCoverage, readLiveCoverage } from "../cron/osv-live-coverage";
import type { Env } from "../env";
import { jsonUtf8 } from "../lib/http";
import { loadStatus } from "../site/data";
import { loadSocialStatus } from "../social/status";
import type { CoverageRow } from "../../site/status";

const status = new Hono<{ Bindings: Env }>();

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

// A KV fault reads as no summary: the live fields are null and the route still answers.
async function liveCoverage(kv: KVNamespace): Promise<LiveCoverage | null> {
  try {
    return await readLiveCoverage(kv);
  } catch (err) {
    console.error(JSON.stringify({ lane: "status", step: "live-coverage", err: errText(err) }));
    return null;
  }
}

// TCS-111: the live figures of the daily job (src/cron/osv-live-coverage.ts),
// beside the backfill ones. `live_skipped` is the larger of the backfill
// skipped count and the live skip-prefix count: the ids the backfill skipped
// stay in OSV's list, and every live MAL- id is skipped. Null when unknown,
// never 0; a runtime row (imported null) has no OSV figures.
function withLive(row: CoverageRow, live: LiveCoverage | null) {
  const e = row.imported === null ? undefined : live?.ecosystems[row.ecosystem];
  if (!e) return { ...row, live_stored: null, live_skipped: null, live_at: null };
  return {
    ...row,
    live_stored: e.stored,
    live_skipped: e.prefix_skipped === null ? null : Math.max(row.skipped ?? 0, e.prefix_skipped),
    live_at: e.at,
  };
}

// The social block (TCS-106) and the live coverage summary (TCS-111) are read in parallel with the sources and coverage.
status.get("/", async (c) => {
  const [data, social, live] = await Promise.all([
    loadStatus(c.env.DB, { ledger: true, coverage: true }),
    loadSocialStatus(c.env.DB, new Date()),
    liveCoverage(c.env.CURSORS),
  ]);
  const coverage = data.coverage?.map((r) => withLive(r, live));
  return jsonUtf8(c, { ...data, ...(coverage ? { coverage } : {}), social }, 200, { "Cache-Control": "no-cache" });
});

export default status;
