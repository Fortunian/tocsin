// The cvelist ingester (TCS-124). It reads cves/delta.json of the official CVE
// List (CVEProject/cvelistV5) and only the changes newer than the stored
// cursor. Each changed CVE 5 record is read once. Each affected[] entry that
// resolves to an enabled product_catalog row becomes one advisory with
// ecosystem "product", component "<vendor>:<product>" (the catalog id) and
// source_id "<CVE>|<vendor>:<product>". An entry outside the catalog is skipped.
//
// Resolution: one alias read per record (product_aliases PRIMARY KEY, then
// product_catalog PRIMARY KEY). Keys are the CNA pair "<vendor>|<product>"
// (trimmed, lowercased) and the "vendor:product" part of each cpe 2.3 string.
//
// Version mapping (CVE 5 versions[] with status "affected"):
//   version + lessThan X        -> {introduced: version, fixed: X}
//   version + lessThanOrEqual X -> {introduced: version, last_affected: X}
//   version + lessThan "*" with changes[] -> {introduced: version, fixed: first
//     unaffected "at"}; each later unaffected "at" on another branch (another
//     prefix before its last dot) adds {introduced: <branch>.0, fixed: at}
//   version alone               -> {introduced: version, last_affected: version}
// A product entry with a version string that is not a version (free text)
// is stored with no range and a "check the advisory" action, plus a warning.
//
// Cursor: config_json.cursor is the dateUpdated of the last change read in
// full, or the delta fetchTime once the whole delta is read. A run stops at
// max_writes_per_tick advisory writes and keeps the cursor before the unread
// change, so the next tick starts there.
// Knobs (sources.config_json of row "cvelist", seeded by migration 0039):
// delta_url, cursor, max_writes_per_tick, d1_retry_attempts, d1_retry_base_ms.
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import type { AdvisoryInput, IngestContext, Ingester, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";
import { labelFromScore } from "../schema/severity";
import type { AffectedRange, SeverityLabel } from "../schema/advisory";

// Code fallbacks for sources.config_json of row "cvelist" (repo iron rule 5).
const DEFAULTS = {
  delta_url: "https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/delta.json",
  max_writes_per_tick: 200,
};

export const CVELIST_SQL = {
  // json_each drives the join: one PK seek on product_aliases per key, then the product_catalog PK.
  resolve:
    "SELECT a.alias AS alias, c.id AS id FROM json_each(?) k CROSS JOIN product_aliases a ON a.alias = k.value JOIN product_catalog c ON c.id = a.product_id WHERE c.enabled = 1",
  // sources PRIMARY KEY.
  setCursor: "UPDATE sources SET config_json = json_set(config_json, '$.cursor', ?) WHERE id = ?",
} as const;

const VERSION = /^[0-9][0-9A-Za-z.+_~-]*$/;
const MAX_LINE = 200;

interface Change {
  cveId: string;
  githubLink: string;
  dateUpdated: string;
}

interface CveVersion {
  status?: string;
  version?: string;
  lessThan?: string;
  lessThanOrEqual?: string;
  changes?: { at?: string; status?: string }[];
}

interface CveAffected {
  vendor?: string;
  product?: string;
  cpes?: string[];
  versions?: CveVersion[];
}

export class CvelistFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CvelistFormatError";
  }
}

function changesOf(body: unknown): { fetchTime: string; changes: Change[] } {
  const b = body as { fetchTime?: unknown; new?: unknown; updated?: unknown } | null;
  if (typeof b?.fetchTime !== "string" || !Array.isArray(b.new) || !Array.isArray(b.updated)) {
    throw new CvelistFormatError("cvelist delta has no fetchTime/new/updated");
  }
  const latest = new Map<string, Change>();
  for (const c of [...b.new, ...b.updated] as Partial<Change>[]) {
    if (typeof c?.cveId !== "string" || typeof c.githubLink !== "string" || typeof c.dateUpdated !== "string") continue;
    const prev = latest.get(c.cveId);
    if (!prev || prev.dateUpdated < c.dateUpdated) latest.set(c.cveId, c as Change);
  }
  const changes = [...latest.values()].sort((x, y) => (x.dateUpdated < y.dateUpdated ? -1 : x.dateUpdated > y.dateUpdated ? 1 : x.cveId < y.cveId ? -1 : 1));
  return { fetchTime: b.fetchTime, changes };
}

const norm = (s: string) => s.trim().toLowerCase();

function keysOf(a: CveAffected): string[] {
  const keys: string[] = [];
  if (typeof a.vendor === "string" && typeof a.product === "string") keys.push(`${norm(a.vendor)}|${norm(a.product)}`);
  for (const cpe of a.cpes ?? []) {
    const p = typeof cpe === "string" ? cpe.split(":") : [];
    if (p.length > 4 && p[0] === "cpe" && p[1] === "2.3") keys.push(norm(`${p[3]}:${p[4]}`));
  }
  return keys;
}

const branch = (v: string) => v.slice(0, Math.max(v.lastIndexOf("."), 0));

// The ranges of one affected entry, or null when a version string is free text.
export function rangesOf(versions: CveVersion[]): AffectedRange[] | null {
  const out: AffectedRange[] = [];
  for (const v of versions) {
    if (v.status !== "affected") continue;
    const start = v.version ?? "";
    if (!VERSION.test(start)) return null;
    if (v.lessThanOrEqual !== undefined) {
      if (!VERSION.test(v.lessThanOrEqual)) return null;
      out.push({ introduced: start, last_affected: v.lessThanOrEqual });
    } else if (v.lessThan !== undefined && v.lessThan !== "*") {
      if (!VERSION.test(v.lessThan)) return null;
      out.push({ introduced: start, fixed: v.lessThan });
    } else if (v.lessThan === "*") {
      const fixes = (v.changes ?? []).filter((c) => c.status === "unaffected").map((c) => c.at ?? "");
      if (fixes.some((f) => !VERSION.test(f))) return null;
      if (fixes.length === 0) out.push({ introduced: start });
      fixes.forEach((at, i) => {
        if (i === 0) out.push({ introduced: start, fixed: at });
        else if (branch(at) !== branch(fixes[i - 1]) && branch(at) !== "") out.push({ introduced: `${branch(at)}.0`, fixed: at });
      });
    } else {
      out.push({ introduced: start, last_affected: start });
    }
  }
  return out;
}

function line(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 3)}...` : one;
}

function severityOf(cna: Record<string, unknown>): { score?: number; label: SeverityLabel } {
  const metrics = Array.isArray(cna.metrics) ? (cna.metrics as Record<string, { baseScore?: unknown }>[]) : [];
  for (const kind of ["cvssV4_0", "cvssV3_1", "cvssV3_0"]) {
    for (const m of metrics) {
      const s = m[kind]?.baseScore;
      if (typeof s === "number" && s >= 0 && s <= 10) return { score: s, label: labelFromScore(s) };
    }
  }
  return { label: "unknown" };
}

function docsOf(record: unknown, resolved: Map<string, string>, warnings: string[]): { doc: AdvisoryInput; sourceId: string }[] {
  const r = record as { cveMetadata?: Record<string, unknown>; containers?: { cna?: Record<string, unknown> } } | null;
  const meta = r?.cveMetadata ?? {};
  const cna = r?.containers?.cna;
  const cve = meta.cveId;
  if (typeof cve !== "string" || !cna) throw new CvelistFormatError("CVE record has no cveId or cna container");
  const published = typeof meta.datePublished === "string" ? meta.datePublished : typeof meta.dateUpdated === "string" ? meta.dateUpdated : "";
  const modified = typeof meta.dateUpdated === "string" ? meta.dateUpdated : published;
  const descs = Array.isArray(cna.descriptions) ? (cna.descriptions as { lang?: string; value?: string }[]) : [];
  const desc = descs.find((d) => d.lang?.startsWith("en"))?.value ?? descs[0]?.value ?? cve;
  const refs = (Array.isArray(cna.references) ? (cna.references as { url?: unknown }[]) : [])
    .map((x) => x.url)
    .filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
  const url = `https://www.cve.org/CVERecord?id=${cve}`;
  const byProduct = new Map<string, AffectedRange[] | null>();
  for (const a of (Array.isArray(cna.affected) ? cna.affected : []) as CveAffected[]) {
    const id = keysOf(a).map((k) => resolved.get(k)).find((x) => x !== undefined);
    if (!id) continue;
    const ranges = rangesOf(Array.isArray(a.versions) ? a.versions : []);
    const prev = byProduct.get(id);
    byProduct.set(id, prev === null || ranges === null ? null : [...(prev ?? []), ...ranges]);
  }
  const out: { doc: AdvisoryInput; sourceId: string }[] = [];
  for (const [product, ranges] of [...byProduct.entries()].sort()) {
    if (ranges === null) warnings.push(`${cve} ${product}: version text is not a version range; stored as check the advisory`);
    const affected = ranges ?? [];
    const fixed = [...new Set(affected.map((x) => x.fixed).filter((f): f is string => f !== undefined))].sort();
    const action =
      ranges === null
        ? `Check the advisory: the affected ${product} versions are given only as text.`
        : fixed.length > 0
          ? `Upgrade ${product} to ${fixed.join(" or ")} or later.`
          : `Check the advisory: no fixed ${product} version is listed.`;
    const sourceId = `${cve}|${product}`;
    out.push({
      sourceId,
      doc: {
        cve_ids: [cve],
        ecosystem: "product",
        component: product,
        affected,
        fixed_versions: fixed,
        severity: severityOf(cna),
        exploited: false,
        published_at: published,
        modified_at: modified,
        summary: line(desc),
        action: line(action),
        references: [...new Set(refs)],
        sources: [{ source: "cvelist", source_id: sourceId, url }],
      },
    });
  }
  return out;
}

async function getJson(f: typeof fetch, url: string): Promise<unknown> {
  const res = await f(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`cvelist HTTP ${res.status} for ${url}`);
  return res.json();
}

async function resolve(db: D1Database, keys: string[], retry: D1RetryOptions): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const { results } = await withD1Retry(() => db.prepare(CVELIST_SQL.resolve).bind(JSON.stringify([...new Set(keys)])).all<{ alias: string; id: string }>(), retry);
  return new Map(results.map((r) => [r.alias, r.id]));
}

// One CVE 5 record to its catalog docs: one alias read, then the same docsOf
// the cron uses. The product backfill route (TCS-129) calls this.
export async function normalizeCveRecord(
  db: D1Database,
  record: unknown,
  warnings: string[],
  retry: D1RetryOptions,
): Promise<{ doc: AdvisoryInput; sourceId: string }[]> {
  const affected = ((record as { containers?: { cna?: { affected?: unknown } } })?.containers?.cna?.affected ?? []) as CveAffected[];
  const resolved = await resolve(db, (Array.isArray(affected) ? affected : []).flatMap(keysOf), retry);
  return docsOf(record, resolved, warnings);
}

export const cvelist: Ingester = {
  id: "cvelist",
  async run(ctx: IngestContext): Promise<RunResult> {
    const cfg = ctx.source.config;
    const deltaUrl = urlConfig(cfg, ctx.source.id, "delta_url", DEFAULTS.delta_url);
    const cap = posIntConfig(cfg, ctx.source.id, "max_writes_per_tick", DEFAULTS.max_writes_per_tick);
    const retry = d1RetryConfig(cfg, ctx.source.id);
    const cursor = typeof cfg.cursor === "string" ? cfg.cursor : "";
    const db = ctx.env.DB;

    const { fetchTime, changes } = changesOf(await getJson(ctx.fetch, deltaUrl));
    const todo = changes.filter((c) => c.dateUpdated > cursor);
    const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };
    let done = cursor;
    let stopped = false;
    for (let i = 0; i < todo.length; i++) {
      const change = todo[i];
      if (result.upserted >= cap) {
        result.incomplete = true;
        result.deferred = todo.length - i;
        stopped = true;
        break;
      }
      try {
        const record = await getJson(ctx.fetch, change.githubLink);
        result.fetched += 1;
        for (const { doc, sourceId } of await normalizeCveRecord(db, record, result.warnings!, retry)) {
          const outcome = await withD1Retry(() => upsertAdvisory(db, doc, { source: "cvelist", source_id: sourceId }), retry);
          if (outcome === "unchanged") result.unchanged += 1;
          else result.upserted += 1;
        }
        done = change.dateUpdated;
      } catch (err) {
        result.errors.push(`${change.cveId}: ${err instanceof Error ? err.message : String(err)}`);
        stopped = true;
        break;
      }
    }
    const next = stopped ? done : fetchTime > done ? fetchTime : done;
    if (next !== cursor) await withD1Retry(() => db.prepare(CVELIST_SQL.setCursor).bind(next, ctx.source.id).run(), retry);
    console.log(JSON.stringify({ source: ctx.source.id, fetched: result.fetched, upserted: result.upserted, unchanged: result.unchanged, deferred: result.deferred ?? 0, cursor: next }));
    return result;
  },
};
