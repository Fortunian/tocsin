// The nvd-cpe ingester (TCS-129). It reads the NVD CVE API 2.0 by a
// lastModStartDate/lastModEndDate window and keeps the CPE configuration
// bounds of enabled product_catalog rows only. Each CVE and product becomes
// (or merges into) the advisory with source_id "<CVE>|<vendor>:<product>",
// ecosystem "product", component the catalog id. No new matcher: the ranges
// are OSV ranges that the catalog row's comparator reads.
//
// CPE bound mapping (configurations[].nodes[].cpeMatch[] with vulnerable true):
//   versionStartIncluding -> introduced (absent: "0")
//   versionEndExcluding   -> fixed
//   versionEndIncluding   -> last_affected
//   an exact version      -> {introduced: v, last_affected: v}
//   versionStartExcluding, or "*" with no bound -> no range: "check the advisory"
//
// Dedup before spend: the window starts at config_json.cursor; a window
// shorter than min_window_minutes makes no call. A CVE whose NVD lastModified
// equals its KV marker nvdcpe:seen:<CVE> writes nothing. Order per CVE: the
// upserts, then the marker; the cursor moves to the window end only after the
// whole window is read and written. A write cap or an error keeps the cursor.
// Knobs (sources.config_json of row "nvd-cpe", seeded by migration 0043):
// api_base, cursor, max_requests_with_key, max_requests_without_key,
// results_per_page, max_window_days, max_writes_per_tick, min_window_minutes,
// d1_retry_attempts, d1_retry_base_ms.
import { CVELIST_SQL } from "./cvelist";
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry } from "./d1-retry";
import { pickNvdScore } from "./nvd";
import type { AdvisoryInput, IngestContext, Ingester, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";
import type { AffectedRange } from "../schema/advisory";
import { labelFromScore } from "../schema/severity";

// Code fallbacks for sources.config_json of row "nvd-cpe" (repo iron rule 5).
// The request caps are below the nvd source's (5 / 50 per 30 s), so nvd and
// nvd-cpe in one tick stay at or under 6 public / 70 keyed calls.
export const NVD_CPE_DEFAULTS = {
  api_base: "https://services.nvd.nist.gov/rest/json/cves/2.0",
  max_requests_with_key: 20,
  max_requests_without_key: 1,
  results_per_page: 2000,
  max_window_days: 120,
  max_writes_per_tick: 200,
  min_window_minutes: 30,
};

export const nvdCpeSeenKey = (cve: string) => `nvdcpe:seen:${cve}`;
const DAY = 86_400_000;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_~-]*$/;
const MAX_LINE = 200;

interface CpeMatch {
  vulnerable?: boolean;
  criteria?: string;
  versionStartIncluding?: string;
  versionStartExcluding?: string;
  versionEndIncluding?: string;
  versionEndExcluding?: string;
}
interface Configuration {
  nodes?: { cpeMatch?: CpeMatch[] }[];
}
interface NvdCve {
  id: string;
  vulnStatus?: string;
  published?: string;
  lastModified?: string;
  descriptions?: { lang?: string; value?: string }[];
  references?: { url?: string }[];
  configurations?: Configuration[];
}

// The ranges per enabled catalog id. null: the product is affected but NVD
// gives no usable bound ("check the advisory").
export function cpeRanges(configurations: Configuration[] | undefined, enabledIds: ReadonlySet<string>): Map<string, AffectedRange[] | null> {
  const out = new Map<string, AffectedRange[] | null>();
  for (const conf of configurations ?? []) {
    for (const node of conf.nodes ?? []) {
      for (const m of node.cpeMatch ?? []) {
        if (m.vulnerable !== true || typeof m.criteria !== "string") continue;
        const p = m.criteria.split(":");
        if (p.length < 6 || p[0] !== "cpe" || p[1] !== "2.3") continue;
        const id = `${p[3]}:${p[4]}`.toLowerCase();
        if (!enabledIds.has(id)) continue;
        const range = rangeOf(p[5], m);
        const prev = out.get(id);
        if (prev === null || range === null) out.set(id, null);
        else out.set(id, [...(prev ?? []), range]);
      }
    }
  }
  return out;
}

function rangeOf(version: string, m: CpeMatch): AffectedRange | null {
  if (m.versionStartExcluding !== undefined) return null;
  const ok = (v: string | undefined) => v === undefined || VERSION.test(v);
  if (![m.versionStartIncluding, m.versionEndExcluding, m.versionEndIncluding].every(ok)) return null;
  if (m.versionEndExcluding !== undefined) return { introduced: m.versionStartIncluding ?? "0", fixed: m.versionEndExcluding };
  if (m.versionEndIncluding !== undefined) return { introduced: m.versionStartIncluding ?? "0", last_affected: m.versionEndIncluding };
  if (m.versionStartIncluding !== undefined) return { introduced: m.versionStartIncluding };
  if (version !== "*" && version !== "-" && VERSION.test(version)) return { introduced: version, last_affected: version };
  return null;
}

// NVD times have no zone ("2021-06-01T13:15:07.853"); they are UTC.
function isoOf(t: string | undefined, fallback: string): string {
  if (typeof t !== "string" || t === "") return fallback;
  const z = /Z$|[+-]\d\d:\d\d$/.test(t) ? t : `${t}Z`;
  const ms = Date.parse(z);
  return Number.isNaN(ms) ? fallback : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function line(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 3)}...` : one;
}

function docOf(cve: NvdCve, product: string, ranges: AffectedRange[] | null, score: number | undefined, nowIso: string): AdvisoryInput {
  const affected = ranges ?? [];
  const fixed = [...new Set(affected.map((x) => x.fixed).filter((f): f is string => f !== undefined))].sort();
  const action =
    ranges === null
      ? `Check the advisory: NVD gives no version bound for ${product}.`
      : fixed.length > 0
        ? `Upgrade ${product} to ${fixed.join(" or ")} or later.`
        : `Check the advisory: no fixed ${product} version is listed.`;
  const desc = cve.descriptions?.find((d) => d.lang?.startsWith("en"))?.value ?? cve.id;
  const refs = (cve.references ?? []).map((r) => r.url).filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
  const sourceId = `${cve.id}|${product}`;
  const published = isoOf(cve.published, nowIso);
  return {
    cve_ids: [cve.id],
    ecosystem: "product",
    component: product,
    affected,
    fixed_versions: fixed,
    severity: score === undefined ? { label: "unknown" } : { score, label: labelFromScore(score) },
    exploited: false,
    published_at: published,
    modified_at: isoOf(cve.lastModified, published),
    summary: line(desc),
    action: line(action),
    references: [...new Set(refs)],
    sources: [{ source: "nvd-cpe", source_id: sourceId, url: `https://nvd.nist.gov/vuln/detail/${cve.id}` }],
  };
}

async function enabledProducts(db: D1Database, retry: { attempts: number; baseMs: number }): Promise<Set<string>> {
  const { results } = await withD1Retry(() => db.prepare(NVD_CPE_SQL.enabled).all<{ id: string }>(), retry);
  return new Set(results.map((r) => r.id));
}

export const NVD_CPE_SQL = {
  // product_catalog is under 200 rows (migration 0039); a full read is bounded.
  enabled: "SELECT id FROM product_catalog WHERE enabled = 1",
  setCursor: CVELIST_SQL.setCursor,
} as const;

export const nvdCpe: Ingester = {
  id: "nvd-cpe",
  async run(ctx: IngestContext): Promise<RunResult> {
    const cfg = ctx.source.config;
    const sid = ctx.source.id;
    const key = (ctx.env.NVD_API_KEY ?? "").trim();
    const apiBase = urlConfig(cfg, sid, "api_base", NVD_CPE_DEFAULTS.api_base);
    const maxRequests = key
      ? posIntConfig(cfg, sid, "max_requests_with_key", NVD_CPE_DEFAULTS.max_requests_with_key)
      : posIntConfig(cfg, sid, "max_requests_without_key", NVD_CPE_DEFAULTS.max_requests_without_key);
    const perPage = posIntConfig(cfg, sid, "results_per_page", NVD_CPE_DEFAULTS.results_per_page);
    const windowDays = posIntConfig(cfg, sid, "max_window_days", NVD_CPE_DEFAULTS.max_window_days);
    const cap = posIntConfig(cfg, sid, "max_writes_per_tick", NVD_CPE_DEFAULTS.max_writes_per_tick);
    const minWindow = posIntConfig(cfg, sid, "min_window_minutes", NVD_CPE_DEFAULTS.min_window_minutes);
    const retry = d1RetryConfig(cfg, sid);
    const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };
    const now = ctx.now();
    const cursor = typeof cfg.cursor === "string" && !Number.isNaN(Date.parse(cfg.cursor)) ? cfg.cursor : now.toISOString();
    const startMs = Date.parse(cursor);
    const endMs = Math.min(now.getTime(), startMs + windowDays * DAY);
    if (endMs - startMs < minWindow * 60_000) return result;
    const start = new Date(startMs).toISOString();
    const end = new Date(endMs).toISOString();
    const db = ctx.env.DB;
    const enabled = await enabledProducts(db, retry);
    const headers: Record<string, string> = { accept: "application/json" };
    if (key) headers.apiKey = key;

    let index = 0;
    let total = Infinity;
    let requests = 0;
    let complete = false;
    try {
      pages: while (index < total) {
        if (requests >= maxRequests) break;
        const url = new URL(apiBase);
        url.searchParams.set("lastModStartDate", start);
        url.searchParams.set("lastModEndDate", end);
        url.searchParams.set("resultsPerPage", String(perPage));
        url.searchParams.set("startIndex", String(index));
        requests += 1;
        const res = await ctx.fetch(url.href, { headers });
        if (!res.ok) throw new Error(`nvd-cpe HTTP ${res.status} for ${url.href}`);
        const body = (await res.json()) as { totalResults?: unknown; vulnerabilities?: { cve?: NvdCve }[] };
        if (!Array.isArray(body.vulnerabilities) || typeof body.totalResults !== "number") throw new Error("nvd-cpe: answer has no vulnerabilities list");
        total = body.totalResults;
        for (const v of body.vulnerabilities) {
          const cve = v.cve;
          if (!cve || typeof cve.id !== "string") continue;
          result.fetched += 1;
          if (cve.vulnStatus === "Rejected") continue;
          const lastMod = cve.lastModified ?? "";
          if (lastMod !== "" && (await ctx.env.CURSORS.get(nvdCpeSeenKey(cve.id))) === lastMod) continue;
          const ranges = cpeRanges(cve.configurations, enabled);
          if (result.upserted + ranges.size > cap && ranges.size > 0) {
            result.incomplete = true;
            break pages;
          }
          const score = pickNvdScore({ vulnerabilities: [v] }, cve.id);
          for (const [product, r] of [...ranges.entries()].sort()) {
            if (r === null) result.warnings!.push(`${cve.id} ${product}: no version bound; stored as check the advisory`);
            const doc = docOf(cve, product, r, score, now.toISOString());
            const outcome = await withD1Retry(() => upsertAdvisory(db, doc, { source: "nvd-cpe", source_id: `${cve.id}|${product}` }), retry);
            if (outcome === "unchanged") result.unchanged += 1;
            else result.upserted += 1;
          }
          if (lastMod !== "") await ctx.env.CURSORS.put(nvdCpeSeenKey(cve.id), lastMod);
        }
        index += body.vulnerabilities.length;
        if (body.vulnerabilities.length === 0) break;
      }
      complete = index >= total;
      if (!complete && !result.incomplete) result.incomplete = true;
    } catch (err) {
      result.errors.push(err instanceof Error ? err.message : String(err));
    }
    if (complete && result.errors.length === 0 && !result.incomplete) {
      await withD1Retry(() => db.prepare(NVD_CPE_SQL.setCursor).bind(end, sid).run(), retry);
    }
    console.log(JSON.stringify({ source: sid, fetched: result.fetched, upserted: result.upserted, unchanged: result.unchanged, requests, cursor: complete ? end : cursor }));
    return result;
  },
};
