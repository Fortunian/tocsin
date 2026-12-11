// TCS-111: the daily live coverage snapshot. backfill.imported and .skipped are
// written only by a backfill run, so they freeze after it. This job writes, per
// enabled OSV ecosystem, the ids stored now (backfill plus incremental ingest)
// and the ids skipped now, into backfill.live_stored / live_skipped / live_at
// (migrations/0035). /v1/status shows them; scripts/launch-check.sh cov-count reads them.
import type { Env } from "../env";
import { OSV_CONFIG_SQL, readConfig } from "../ingest/osv";

// Daily (05:29Z), in wrangler.toml [triggers]: 48 minutes before the nightly launch-check (06:17Z).
export const COVERAGE_COUNT_CRON = "29 5 * * *";

// Distinct bare OSV ids stored for one ecosystem. A Debian or Alpine record writes one
// doc per release (`DSA-1#Debian:12/openssl`); OSV's CSV counts ids, so the `#` suffix
// is cut. Uses idx_advisories_ecosystem_cursor (ecosystem = ?) and the advisory_sources
// PK (source, source_id) / idx_advisory_sources_advisory_id for the join.
export const LIVE_STORED_SQL =
  "SELECT COUNT(DISTINCT CASE WHEN instr(s.source_id, '#') > 0 THEN substr(s.source_id, 1, instr(s.source_id, '#') - 1) ELSE s.source_id END) AS stored " +
  "FROM advisories a JOIN advisory_sources s ON s.advisory_id = a.id AND s.source = 'osv' WHERE a.ecosystem = ?1";
const BACKFILL_SQL = "SELECT ecosystem, skipped FROM backfill";
// Only the live columns; the backfill figures are the import route's (BACKFILL_UPSERT_SQL).
const LIVE_UPDATE_SQL = "UPDATE backfill SET live_stored = ?1, live_skipped = ?2, live_at = ?3 WHERE ecosystem = ?4";

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

// Streams <base>/<eco>/modified_id.csv ("modified,id" lines) and counts the ids,
// and the ids that start with one of `prefixes`. No row cap: it holds one line at a time.
export async function countCsvIds(fetchFn: typeof fetch, csvBase: string, eco: string, prefixes: string[]): Promise<{ total: number; prefixed: number }> {
  const url = `${csvBase}/${encodeURIComponent(eco)}/modified_id.csv`;
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`OSV HTTP ${res.status} for ${url}`);
  if (!res.body) throw new Error(`OSV empty body for ${url}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let total = 0;
  let prefixed = 0;
  const take = (raw: string) => {
    const line = raw.replace(/\r$/, "");
    const comma = line.indexOf(",");
    const id = comma === -1 ? "" : line.slice(comma + 1);
    if (id === "") return;
    total += 1;
    if (prefixes.some((p) => id.startsWith(p))) prefixed += 1;
  };
  let buffer = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += chunk.value;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      take(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  if (buffer !== "") take(buffer);
  return { total, prefixed };
}

// ISO with whole seconds, so jq fromdateiso8601 reads it.
const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");

export async function runCoverageCounts(env: Env, now: Date, fetchFn: typeof fetch = fetch): Promise<{ ecosystems: number; written: number; csv_errors: number }> {
  const [cfgRes, backfillRes] = await env.DB.batch([env.DB.prepare(OSV_CONFIG_SQL), env.DB.prepare(BACKFILL_SQL)]);
  const cfgRow = cfgRes.results[0] as { config_json: string } | undefined;
  const cfg = readConfig(cfgRow ? (JSON.parse(cfgRow.config_json) as Record<string, unknown>) : {});
  const skippedBy = new Map((backfillRes.results as { ecosystem: string; skipped: number }[]).map((b) => [b.ecosystem, b.skipped]));
  // Only ecosystems with a backfill row: the UPDATE never creates one.
  const ecos = cfg.ecosystems.filter((e) => skippedBy.has(e));

  const counted = await Promise.all(
    ecos.map(async (eco) => {
      const [stored, csv] = await Promise.all([
        env.DB.prepare(LIVE_STORED_SQL).bind(eco).first<{ stored: number }>(),
        countCsvIds(fetchFn, cfg.csv_base, eco, cfg.skip_id_prefixes).catch((err: unknown) => {
          console.error(JSON.stringify({ lane: "coverage-counts", ecosystem: eco, step: "csv", err: errText(err) }));
          return null;
        }),
      ]);
      return { eco, stored: stored?.stored ?? 0, csv };
    }),
  );
  const at = isoSeconds(now);
  const writes = counted
    .filter((c): c is { eco: string; stored: number; csv: { total: number; prefixed: number } } => c.csv !== null)
    .map((c) => env.DB.prepare(LIVE_UPDATE_SQL).bind(c.stored, Math.max(skippedBy.get(c.eco) ?? 0, c.csv.prefixed), at, c.eco));
  if (writes.length) await env.DB.batch(writes);
  const out = { ecosystems: ecos.length, written: writes.length, csv_errors: counted.length - writes.length };
  console.log(JSON.stringify({ lane: "coverage-counts", ...out }));
  return out;
}
