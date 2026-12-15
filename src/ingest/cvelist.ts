// cvelist (TCS-124): the CVE List delta of CVEProject/cvelistV5. One run reads
// cves/delta.json and only the changes newer than config_json.cursor. Each CVE
// JSON 5 record is read, and each CNA affected[] entry whose "vendor|product"
// pair is a catalog alias (product_aliases, migration 0039) is stored as one
// advisory with ecosystem "product" and component "<vendor>:<product>".
// Entries outside the catalog are not stored. A version that does not parse is
// stored with no range, an action that says it may affect you, and a warning.
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import { posIntConfig, urlConfig } from "./config";
import { labelFromScore } from "./cvss";
import type { AdvisoryInput, IngestContext, Ingester, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";
import type { AffectedRange } from "../schema/advisory";

// Code fallbacks for the keys of the sources row 'cvelist' config_json
// (migration 0039; repo iron rule 5).
export const CVELIST_DEFAULTS = {
  delta_url: "https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/delta.json",
  // sources.config_json.max_writes_per_tick
  max_writes_per_tick: 200,
  // sources.config_json.fetch_batch_size: record fetches that run in parallel.
  fetch_batch_size: 10,
} as const;

export const CVELIST_SQL = {
  // product_aliases PRIMARY KEY (alias), then product_catalog PRIMARY KEY (id).
  resolve:
    "SELECT a.alias, c.id FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id WHERE a.alias IN (SELECT value FROM json_each(?)) AND c.enabled = 1",
  setCursor: "UPDATE sources SET config_json = json_set(config_json, '$.cursor', ?) WHERE id = ?",
} as const;

interface Change {
  cveId?: unknown;
  cveOrgLink?: unknown;
  githubLink?: unknown;
  dateUpdated?: unknown;
}

export interface CveVersion {
  status?: unknown;
  version?: unknown;
  lessThan?: unknown;
  lessThanOrEqual?: unknown;
  changes?: unknown;
}

const VERSION = /^[0-9][0-9A-Za-z.+_-]*$/;
const isVer = (v: unknown): v is string => typeof v === "string" && VERSION.test(v);

// CVE 5 versions[] of one affected entry -> OSV ranges. lessThan -> introduced/
// fixed, lessThanOrEqual -> introduced/last_affected, a bare version -> that
// one version. "*" is an open end; an open range with "unaffected" changes
// ends at the first change. Any affected entry that does not parse sets unknown.
export function mapVersions(versions: CveVersion[]): { affected: AffectedRange[]; fixed: string[]; unknown: boolean } {
  const affected: AffectedRange[] = [];
  const fixed: string[] = [];
  let unknown = false;
  for (const v of versions) {
    if (v.status !== "affected") continue;
    const start = v.version === "0" || v.version === "*" ? "0" : v.version;
    if (!isVer(start)) {
      unknown = true;
      continue;
    }
    if (v.lessThan !== undefined) {
      if (v.lessThan === "*") {
        const ends = (Array.isArray(v.changes) ? v.changes : [])
          .filter((c: { status?: unknown; at?: unknown }) => c?.status === "unaffected")
          .map((c: { at?: unknown }) => c.at);
        if (!ends.every(isVer)) {
          unknown = true;
          continue;
        }
        if (ends.length === 0) affected.push({ introduced: start });
        else {
          affected.push({ introduced: start, fixed: ends[0] as string });
          fixed.push(...(ends as string[]));
        }
      } else if (isVer(v.lessThan)) {
        affected.push({ introduced: start, fixed: v.lessThan });
        fixed.push(v.lessThan);
      } else unknown = true;
    } else if (v.lessThanOrEqual !== undefined) {
      if (isVer(v.lessThanOrEqual) || v.lessThanOrEqual === "*") {
        affected.push(v.lessThanOrEqual === "*" ? { introduced: start } : { introduced: start, last_affected: v.lessThanOrEqual });
      } else unknown = true;
    } else if (start !== "0") {
      affected.push({ introduced: start, last_affected: start });
    } else unknown = true;
  }
  return { affected, fixed: [...new Set(fixed)], unknown };
}

// The schema allows one line of at most 200 chars for summary and action.
const oneLine = (t: string) => {
  const s = t.replace(/\s+/g, " ").trim();
  return s.length <= 200 ? s : `${s.slice(0, 199)}…`;
};

const pairKey = (vendor: unknown, product: unknown) =>
  `${String(vendor ?? "").trim().toLowerCase()}|${String(product ?? "").trim().toLowerCase()}`;

type CveRecord = {
  cveMetadata?: { cveId?: string; state?: string; datePublished?: string; dateUpdated?: string };
  containers?: {
    cna?: {
      affected?: { vendor?: unknown; product?: unknown; versions?: CveVersion[] }[];
      descriptions?: { lang?: string; value?: string }[];
      references?: { url?: string }[];
      metrics?: Record<string, { baseScore?: number } | unknown>[];
    };
  };
};

function score(rec: CveRecord): number | undefined {
  for (const m of rec.containers?.cna?.metrics ?? []) {
    for (const k of ["cvssV4_0", "cvssV3_1", "cvssV3_0"]) {
      const s = (m[k] as { baseScore?: unknown } | undefined)?.baseScore;
      if (typeof s === "number") return s;
    }
  }
  return undefined;
}

// The advisories of one record, keyed by source_id "CVE|vendor:product".
export function recordAdvisories(rec: CveRecord, aliases: Map<string, string>, url: string): { sourceId: string; doc: AdvisoryInput; unknown: boolean }[] {
  const meta = rec.cveMetadata ?? {};
  const cna = rec.containers?.cna;
  if (!meta.cveId || meta.state !== "PUBLISHED" || !cna) return [];
  const byProduct = new Map<string, { affected: AffectedRange[]; fixed: string[]; unknown: boolean }>();
  for (const a of cna.affected ?? []) {
    const id = aliases.get(pairKey(a.vendor, a.product));
    if (!id) continue;
    const m = mapVersions(Array.isArray(a.versions) ? a.versions : []);
    const cur = byProduct.get(id) ?? { affected: [], fixed: [], unknown: false };
    cur.affected.push(...m.affected);
    cur.fixed.push(...m.fixed);
    cur.unknown ||= m.unknown || m.affected.length === 0;
    byProduct.set(id, cur);
  }
  const s = score(rec);
  const summary = (cna.descriptions ?? []).find((d) => d.lang?.startsWith("en"))?.value ?? meta.cveId;
  const refs = [...new Set((cna.references ?? []).map((r) => r.url).filter((u): u is string => typeof u === "string"))];
  const published = meta.datePublished ?? meta.dateUpdated ?? new Date(0).toISOString();
  const out: { sourceId: string; doc: AdvisoryInput; unknown: boolean }[] = [];
  for (const [component, m] of [...byProduct].sort(([x], [y]) => (x < y ? -1 : 1))) {
    const fixed = [...new Set(m.fixed)];
    const action = m.unknown
      ? "This may affect you: the CVE record gives its versions as free text. Check the advisory."
      : fixed.length > 0
        ? `Upgrade to ${fixed.join(" or ")} or later.`
        : "No fixed version is listed. Check the advisory.";
    out.push({
      sourceId: `${meta.cveId}|${component}`,
      unknown: m.unknown,
      doc: {
        cve_ids: [meta.cveId],
        ecosystem: "product",
        component,
        affected: m.unknown ? [] : m.affected,
        fixed_versions: m.unknown ? [] : fixed,
        severity: s === undefined ? { label: "unknown" } : { score: s, label: labelFromScore(s) },
        exploited: false,
        published_at: published,
        modified_at: meta.dateUpdated ?? published,
        summary: oneLine(summary),
        action: oneLine(action),
        references: refs,
        sources: [{ source: "cvelist", source_id: `${meta.cveId}|${component}`, url }],
      },
    });
  }
  return out;
}

async function run(ctx: IngestContext): Promise<RunResult> {
  const raw = ctx.source.config;
  const deltaUrl = urlConfig(raw, "cvelist", "delta_url", CVELIST_DEFAULTS.delta_url);
  const maxWrites = posIntConfig(raw, "cvelist", "max_writes_per_tick", CVELIST_DEFAULTS.max_writes_per_tick);
  const batchSize = posIntConfig(raw, "cvelist", "fetch_batch_size", CVELIST_DEFAULTS.fetch_batch_size);
  const retry: D1RetryOptions = d1RetryConfig(raw, "cvelist");
  const cursor = typeof raw.cursor === "string" ? raw.cursor : "";
  const db = ctx.env.DB;
  const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };

  const res = await ctx.fetch(deltaUrl);
  if (!res.ok) throw new Error(`cvelist delta HTTP ${res.status}`);
  const delta = (await res.json()) as { fetchTime?: unknown; new?: Change[]; updated?: Change[] };
  result.fetched = 1;
  if (typeof delta.fetchTime !== "string") throw new Error("cvelist delta has no fetchTime");
  if (delta.fetchTime <= cursor) return result;

  const latest = new Map<string, Change>();
  for (const c of [...(delta.new ?? []), ...(delta.updated ?? [])]) {
    if (typeof c.cveId !== "string" || typeof c.githubLink !== "string" || typeof c.dateUpdated !== "string") continue;
    if (c.dateUpdated <= cursor) continue;
    const prev = latest.get(c.cveId);
    if (!prev || String(prev.dateUpdated) < c.dateUpdated) latest.set(c.cveId, c);
  }
  const changes = [...latest.values()].sort((a, b) => (String(a.dateUpdated) < String(b.dateUpdated) ? -1 : 1));

  let writes = 0;
  for (let i = 0; i < changes.length; i += batchSize) {
    const slice = changes.slice(i, i + batchSize);
    const records = await Promise.all(
      slice.map(async (c) => {
        const r = await ctx.fetch(String(c.githubLink));
        result.fetched += 1;
        if (!r.ok) throw new Error(`cvelist ${String(c.cveId)} HTTP ${r.status}`);
        return { change: c, rec: (await r.json()) as CveRecord };
      }),
    );
    const keys = new Set<string>();
    for (const { rec } of records) for (const a of rec.containers?.cna?.affected ?? []) keys.add(pairKey(a.vendor, a.product));
    const { results } = await withD1Retry(() => db.prepare(CVELIST_SQL.resolve).bind(JSON.stringify([...keys])).all<{ alias: string; id: string }>(), retry);
    const aliases = new Map(results.map((r) => [r.alias, r.id]));
    for (const { change, rec } of records) {
      const url = typeof change.cveOrgLink === "string" ? change.cveOrgLink : `https://www.cve.org/CVERecord?id=${String(change.cveId)}`;
      for (const a of recordAdvisories(rec, aliases, url)) {
        if (writes >= maxWrites) {
          // The cursor stays: the next tick reads this delta again, and the
          // rows already written come back unchanged.
          result.incomplete = true;
          return result;
        }
        const outcome = await withD1Retry(() => upsertAdvisory(db, a.doc, { source: "cvelist", source_id: a.sourceId }), retry);
        if (outcome === "unchanged") result.unchanged += 1;
        else {
          result.upserted += 1;
          writes += 1;
        }
        if (a.unknown) result.warnings!.push(`${a.sourceId}: free-text versions, stored with no range`);
      }
    }
  }
  await withD1Retry(() => db.prepare(CVELIST_SQL.setCursor).bind(delta.fetchTime, ctx.source.id).run(), retry);
  return result;
}

export const cvelist: Ingester = { id: "cvelist", run };
