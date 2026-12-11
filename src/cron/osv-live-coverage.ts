// TCS-111: the live coverage figures of /v1/status. Once a day (LIVE_COVERAGE_CRON,
// before the 06:17Z launch check) this job counts, per enabled OSV ecosystem,
// the distinct OSV records Tocsin stores (backfill plus the incremental cron)
// and the ids in OSV's modified_id.csv that the osv config skips on purpose
// (skip_id_prefixes, MAL-). It stores one summary in KV; the status route reads
// it. The count reads the whole osv slice of advisory_sources, so it never runs
// in the request path (repo iron rule 8).
import type { Env } from "../env";
import { countIdsWithPrefix } from "../ingest/osv-client";
import { OSV_CONFIG_SQL, readConfig } from "../ingest/osv";

export const LIVE_COVERAGE_KEY = "coverage:live:v1";

// Distinct bare OSV ids per advisory ecosystem. A record with many packages or
// releases has one source row per doc (`<id>#<scope>/<name>`, osvSourceId); the
// part before '#' is the OSV id, so one record counts once. CROSS JOIN keeps
// advisory_sources outer: the read walks its primary key range for source 'osv'
// and seeks advisories by primary key (EXPLAIN proof in
// tests/cron/osv-live-coverage.tcs-111.test.ts).
export const LIVE_STORED_SQL =
  "SELECT a.ecosystem AS ecosystem, COUNT(DISTINCT CASE WHEN instr(s.source_id, '#') > 0 THEN substr(s.source_id, 1, instr(s.source_id, '#') - 1) ELSE s.source_id END) AS stored " +
  "FROM advisory_sources s CROSS JOIN advisories a ON a.id = s.advisory_id WHERE s.source = 'osv' GROUP BY a.ecosystem";

export interface LiveEcosystem {
  // Distinct OSV records stored for the ecosystem.
  stored: number;
  // Ids in OSV's CSV with a skip prefix; null until one CSV read of the ecosystem succeeded.
  prefix_skipped: number | null;
  // Time of the last successful CSV read of the ecosystem; null when there was none.
  at: string | null;
}

export interface LiveCoverage {
  v: 1;
  at: string;
  ecosystems: Record<string, LiveEcosystem>;
}

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function isLiveCoverage(v: unknown): v is LiveCoverage {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Partial<LiveCoverage>;
  return c.v === 1 && typeof c.at === "string" && typeof c.ecosystems === "object" && c.ecosystems !== null && !Array.isArray(c.ecosystems);
}

// The stored summary, or null when there is none (or it has another shape).
export async function readLiveCoverage(kv: KVNamespace): Promise<LiveCoverage | null> {
  const v = await kv.get<unknown>(LIVE_COVERAGE_KEY, "json");
  return isLiveCoverage(v) ? v : null;
}

// Writes the summary. A failed CSV read keeps that ecosystem's previous
// prefix_skipped and `at`, the other ecosystems are written, and then the job
// rejects so the cron run is marked failed. A failed D1 read writes nothing.
export async function runLiveCoverage(env: Env, now: Date, fetchFn: typeof fetch): Promise<LiveCoverage> {
  const [cfgRes, storedRes] = await env.DB.batch([env.DB.prepare(OSV_CONFIG_SQL), env.DB.prepare(LIVE_STORED_SQL)]);
  const cfgRow = cfgRes.results[0] as { config_json: string } | undefined;
  const cfg = readConfig(cfgRow ? (JSON.parse(cfgRow.config_json) as Record<string, unknown>) : {});
  const grouped = storedRes.results as unknown as { ecosystem: string; stored: number }[];
  const stored = new Map(grouped.map((r) => [r.ecosystem, r.stored]));

  const [prev, ...counts] = await Promise.allSettled([
    readLiveCoverage(env.CURSORS),
    ...cfg.ecosystems.map((eco) => countIdsWithPrefix(fetchFn, cfg.csv_base, eco, cfg.skip_id_prefixes)),
  ]);
  const before = prev.status === "fulfilled" ? prev.value : null;

  const at = now.toISOString();
  const ecosystems: Record<string, LiveEcosystem> = {};
  const failed: { eco: string; err: string }[] = [];
  cfg.ecosystems.forEach((eco, i) => {
    const c = counts[i] as PromiseSettledResult<number>;
    if (c.status === "fulfilled") {
      ecosystems[eco] = { stored: stored.get(eco) ?? 0, prefix_skipped: c.value, at };
    } else {
      const old = before?.ecosystems[eco];
      ecosystems[eco] = { stored: stored.get(eco) ?? 0, prefix_skipped: old?.prefix_skipped ?? null, at: old?.at ?? null };
      failed.push({ eco, err: errText(c.reason) });
    }
  });
  const summary: LiveCoverage = { v: 1, at, ecosystems };
  await env.CURSORS.put(LIVE_COVERAGE_KEY, JSON.stringify(summary));
  console.log(JSON.stringify({ lane: "live-coverage", read: grouped.length, ecosystems: cfg.ecosystems.length, csv_failed: failed.map((f) => f.eco) }));
  if (failed.length > 0) {
    throw new Error(`live-coverage: modified_id.csv read failed for ${failed.map((f) => `${f.eco} (${f.err})`).join("; ")}`);
  }
  return summary;
}
