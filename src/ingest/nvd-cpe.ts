// The nvd-cpe ingester (TCS-129). It reads the NVD CVE API 2.0 by a
// lastModStartDate/lastModEndDate window and keeps the CPE configuration bounds
// of the enabled product_catalog rows only. It uses the existing matcher: the
// bounds become OSV ranges on the advisory of the same CVE and product
// (source_id "<CVE>|<vendor>:<product>", ecosystem "product"). When cvelist
// already wrote that advisory, upsertAdvisory merges into it (cve_primary,
// ecosystem and component match), so one row carries both sources.
//
// Bound mapping (configurations[].nodes[].cpeMatch[] with vulnerable = true):
//   versionStartIncluding S + versionEndExcluding E -> {introduced: S, fixed: E}
//   versionStartIncluding S + versionEndIncluding E -> {introduced: S, last_affected: E}
//   no start + versionEndExcluding E                -> {introduced: "0", fixed: E}
//   no start + versionEndIncluding E                -> {introduced: "0", last_affected: E}
//   an exact version V in the CPE (not * or -)      -> {introduced: V, last_affected: V}
//   versionStartExcluding, or * with no bound       -> no range: "check the advisory"
// A product with one "check the advisory" entry is stored with no range at all,
// so an unbounded entry never reads as a narrower range. vulnerable = false
// (a platform the product runs on) is ignored.
//
// Dedup before spend (repo iron rule 7): config_json.cursor is the start of the
// next window; a window that would start less than min_window_minutes ago makes
// no NVD call. KV nvdcpe:seen:<CVE> holds the NVD lastModified of the last
// write; a CVE with the same lastModified is skipped with 0 writes.
// A run stops at max_writes_per_tick writes and keeps the cursor at the
// lastModified of the last CVE read in full. An NVD error throws: the cursor stays.
// Knobs (sources.config_json of row "nvd-cpe", seeded by migration 0043):
// api_base, cursor, max_requests_with_key, max_requests_without_key,
// results_per_page, max_window_days, max_writes_per_tick, min_window_minutes,
// d1_retry_attempts, d1_retry_base_ms. Env NVD_API_KEY is optional.
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import type { AdvisoryInput, IngestContext, Ingester, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";
import { labelFromScore } from "../schema/severity";
import type { AffectedRange, SeverityLabel } from "../schema/advisory";

// Code fallbacks for sources.config_json of row "nvd-cpe" (repo iron rule 5).
// The request caps follow the NVD public rate limit (5 per 30 s without a key, 50 with one).
const DEFAULTS = {
  api_base: "https://services.nvd.nist.gov/rest/json/cves/2.0",
  max_requests_with_key: 50,
  max_requests_without_key: 5,
  results_per_page: 2000,
  // NVD refuses a lastMod window over 120 days.
  max_window_days: 120,
  max_writes_per_tick: 200,
  min_window_minutes: 30,
};

export const NVD_CPE_SQL = {
  // product_catalog is a bounded table (about 150 rows); a full read once per tick.
  enabled: "SELECT id FROM product_catalog WHERE enabled = 1",
  // sources PRIMARY KEY.
  setCursor: "UPDATE sources SET config_json = json_set(config_json, '$.cursor', ?) WHERE id = ?",
} as const;

export const nvdCpeSeenKey = (cve: string) => `nvdcpe:seen:${cve}`;

const VERSION = /^[0-9][0-9A-Za-z.+_~-]*$/;
const MAX_LINE = 200;
const DAY_MS = 86_400_000;

interface CpeMatch {
  vulnerable?: boolean;
  criteria?: string;
  versionStartIncluding?: string;
  versionStartExcluding?: string;
  versionEndIncluding?: string;
  versionEndExcluding?: string;
}

export interface NvdCve {
  id: string;
  published?: string;
  lastModified: string;
  descriptions?: { lang?: string; value?: string }[];
  metrics?: Record<string, { type?: string; cvssData?: { baseScore?: unknown } }[]>;
  references?: { url?: unknown }[];
  configurations?: { nodes?: { cpeMatch?: CpeMatch[] }[] }[];
}

export class NvdCpeFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NvdCpeFormatError";
  }
}

function rangeOf(m: CpeMatch, version: string): AffectedRange | null {
  if (m.versionStartExcluding !== undefined) return null;
  const start = m.versionStartIncluding;
  const end = m.versionEndExcluding ?? m.versionEndIncluding;
  if (start === undefined && end === undefined) {
    if (version === "*" || version === "-" || version === "" || !VERSION.test(version)) return null;
    return { introduced: version, last_affected: version };
  }
  if ((start !== undefined && !VERSION.test(start)) || (end !== undefined && !VERSION.test(end))) return null;
  const introduced = start ?? "0";
  if (m.versionEndExcluding !== undefined) return { introduced, fixed: m.versionEndExcluding };
  if (m.versionEndIncluding !== undefined) return { introduced, last_affected: m.versionEndIncluding };
  return { introduced };
}

// The OSV ranges per enabled catalog product of one NVD CVE. A null value
// means "check the advisory" (an entry with no usable bound).
export function cpeRanges(cve: Pick<NvdCve, "configurations">, enabledIds: Set<string>): Map<string, AffectedRange[] | null> {
  const out = new Map<string, AffectedRange[] | null>();
  for (const conf of cve.configurations ?? []) {
    for (const node of conf.nodes ?? []) {
      for (const m of node.cpeMatch ?? []) {
        if (m.vulnerable !== true || typeof m.criteria !== "string") continue;
        const p = m.criteria.split(":");
        if (p.length < 6 || p[0] !== "cpe" || p[1] !== "2.3") continue;
        const id = `${p[3]}:${p[4]}`.toLowerCase();
        if (!enabledIds.has(id)) continue;
        const range = rangeOf(m, p[5]);
        const prev = out.get(id);
        if (prev === null || range === null) {
          out.set(id, null);
          continue;
        }
        const list = prev ?? [];
        if (!list.some((r) => r.introduced === range.introduced && r.fixed === range.fixed && r.last_affected === range.last_affected)) list.push(range);
        out.set(id, list);
      }
    }
  }
  return out;
}

// NVD times have no zone; they are UTC.
const utc = (t: string) => (/[zZ]$|[+-]\d\d:\d\d$/.test(t) ? t : `${t}Z`);

function line(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 3)}...` : one;
}

function severityOf(cve: NvdCve): { score?: number; label: SeverityLabel } {
  for (const key of ["cvssMetricV40", "cvssMetricV31", "cvssMetricV30"]) {
    const list = cve.metrics?.[key];
    if (!Array.isArray(list) || list.length === 0) continue;
    const s = (list.find((m) => m?.type === "Primary") ?? list[0])?.cvssData?.baseScore;
    if (typeof s === "number" && s >= 0 && s <= 10) return { score: s, label: labelFromScore(s) };
  }
  return { label: "unknown" };
}

export function docsOfNvd(cve: NvdCve, byProduct: Map<string, AffectedRange[] | null>): { doc: AdvisoryInput; sourceId: string }[] {
  const descs = cve.descriptions ?? [];
  const desc = descs.find((d) => d.lang?.startsWith("en"))?.value ?? descs[0]?.value ?? cve.id;
  const refs = (cve.references ?? []).map((r) => r.url).filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
  const url = `https://nvd.nist.gov/vuln/detail/${cve.id}`;
  const modified = utc(cve.lastModified);
  const published = cve.published ? utc(cve.published) : modified;
  return [...byProduct.entries()].sort().map(([product, ranges]) => {
    const affected = ranges ?? [];
    const fixed = [...new Set(affected.map((r) => r.fixed).filter((f): f is string => f !== undefined))].sort();
    const action =
      ranges === null
        ? `Check the advisory: NVD gives no version range for ${product}.`
        : fixed.length > 0
          ? `Upgrade ${product} to ${fixed.join(" or ")} or later.`
          : `Check the advisory: no fixed ${product} version is listed.`;
    const sourceId = `${cve.id}|${product}`;
    return {
      sourceId,
      doc: {
        cve_ids: [cve.id],
        ecosystem: "product",
        component: product,
        affected,
        fixed_versions: fixed,
        severity: severityOf(cve),
        exploited: false,
        published_at: published,
        modified_at: modified,
        summary: line(desc),
        action: line(action),
        references: [...new Set(refs)],
        sources: [{ source: "nvd-cpe", source_id: sourceId, url }],
      },
    };
  });
}

interface Page {
  totalResults: number;
  vulns: NvdCve[];
}

function pageOf(body: unknown): Page {
  const b = body as { totalResults?: unknown; vulnerabilities?: unknown } | null;
  if (typeof b?.totalResults !== "number" || !Array.isArray(b.vulnerabilities)) throw new NvdCpeFormatError("NVD answer has no totalResults/vulnerabilities");
  const vulns: NvdCve[] = [];
  for (const v of b.vulnerabilities as { cve?: NvdCve }[]) {
    if (typeof v?.cve?.id !== "string" || typeof v.cve.lastModified !== "string") throw new NvdCpeFormatError("NVD vulnerability has no cve.id/lastModified");
    vulns.push(v.cve);
  }
  return { totalResults: b.totalResults, vulns };
}

async function enabledIds(db: D1Database, retry: D1RetryOptions): Promise<Set<string>> {
  const { results } = await withD1Retry(() => db.prepare(NVD_CPE_SQL.enabled).all<{ id: string }>(), retry);
  return new Set(results.map((r) => r.id));
}

export const nvdCpe: Ingester = {
  id: "nvd-cpe",
  async run(ctx: IngestContext): Promise<RunResult> {
    const cfg = ctx.source.config;
    const src = ctx.source.id;
    const key = (ctx.env.NVD_API_KEY ?? "").trim();
    const apiBase = urlConfig(cfg, src, "api_base", DEFAULTS.api_base);
    const maxRequests = key
      ? posIntConfig(cfg, src, "max_requests_with_key", DEFAULTS.max_requests_with_key)
      : posIntConfig(cfg, src, "max_requests_without_key", DEFAULTS.max_requests_without_key);
    const perPage = posIntConfig(cfg, src, "results_per_page", DEFAULTS.results_per_page);
    const maxWindowDays = posIntConfig(cfg, src, "max_window_days", DEFAULTS.max_window_days);
    const cap = posIntConfig(cfg, src, "max_writes_per_tick", DEFAULTS.max_writes_per_tick);
    const minWindowMin = posIntConfig(cfg, src, "min_window_minutes", DEFAULTS.min_window_minutes);
    const retry = d1RetryConfig(cfg, src);
    const db = ctx.env.DB;
    const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };

    const cursor = typeof cfg.cursor === "string" ? cfg.cursor : "";
    const startMs = Date.parse(cursor);
    if (!Number.isFinite(startMs)) throw new Error(`${src} config: cursor must be an ISO 8601 time`);
    const nowMs = ctx.now().getTime();
    if (startMs >= nowMs - minWindowMin * 60_000) return result;
    const endMs = Math.min(nowMs, startMs + maxWindowDays * DAY_MS);
    const start = new Date(startMs).toISOString();
    const end = new Date(endMs).toISOString();

    // Read the whole window first, so the CVEs are handled in lastModified order.
    const headers: Record<string, string> = { accept: "application/json" };
    if (key) headers.apiKey = key;
    const vulns: NvdCve[] = [];
    let total = Infinity;
    let requests = 0;
    for (let index = 0; index < total; index += perPage) {
      if (requests >= maxRequests) {
        result.warnings!.push(`window ${start}..${end} needs more than ${maxRequests} NVD requests; lower max_window_days`);
        result.incomplete = true;
        return result;
      }
      const url = new URL(apiBase);
      url.searchParams.set("lastModStartDate", start);
      url.searchParams.set("lastModEndDate", end);
      url.searchParams.set("resultsPerPage", String(perPage));
      url.searchParams.set("startIndex", String(index));
      requests += 1;
      const res = await ctx.fetch(url.href, { headers });
      if (!res.ok) throw new Error(`nvd-cpe HTTP ${res.status} for ${url.href}`);
      const page = pageOf(await res.json());
      total = page.totalResults;
      vulns.push(...page.vulns);
      if (page.vulns.length === 0) break;
    }
    result.fetched = vulns.length;
    vulns.sort((a, b) => (utc(a.lastModified) < utc(b.lastModified) ? -1 : utc(a.lastModified) > utc(b.lastModified) ? 1 : a.id < b.id ? -1 : 1));

    const enabled = await enabledIds(db, retry);
    let done = end;
    for (let i = 0; i < vulns.length; i++) {
      const cve = vulns[i];
      if (result.upserted >= cap) {
        result.incomplete = true;
        result.deferred = vulns.length - i;
        done = utc(vulns[i - 1].lastModified);
        break;
      }
      const byProduct = cpeRanges(cve, enabled);
      if (byProduct.size === 0) continue;
      const seen = await ctx.env.CURSORS.get(nvdCpeSeenKey(cve.id));
      if (seen === cve.lastModified) continue;
      for (const { doc, sourceId } of docsOfNvd(cve, byProduct)) {
        const outcome = await withD1Retry(() => upsertAdvisory(db, doc, { source: "nvd-cpe", source_id: sourceId }), retry);
        if (outcome === "unchanged") result.unchanged += 1;
        else result.upserted += 1;
      }
      await ctx.env.CURSORS.put(nvdCpeSeenKey(cve.id), cve.lastModified);
    }
    if (done !== cursor) await withD1Retry(() => db.prepare(NVD_CPE_SQL.setCursor).bind(done, src).run(), retry);
    console.log(JSON.stringify({ source: src, requests, fetched: result.fetched, upserted: result.upserted, unchanged: result.unchanged, deferred: result.deferred ?? 0, cursor: done }));
    return result;
  },
};
