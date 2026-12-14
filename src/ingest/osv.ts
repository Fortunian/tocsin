// The OSV ingester: lists ids modified since the KV cursor from OSV's
// per-ecosystem modified_id.csv, fetches each record, normalizes it to
// advisory v1 and upserts it. The cursor moves only after a full page.
import { cvss3BaseScore, labelFromScore } from "./cvss";
import { osvAction } from "./osv-action";
import { getVuln, listModifiedSince, type ModifiedRow } from "./osv-client";
import type { AdvisoryInput, IngestContext, Ingester, RunResult } from "./types";
import { InvalidAdvisoryError, upsertAdvisory } from "./upsert";
import { refetchPass, storedOsvKeys, withdrawnDoc } from "./osv-withdrawn";
import type { AffectedRange, SeverityLabel } from "../schema/advisory";

export const CURSOR_KEY = "cursor:osv";
// The osv sources row config (PK of sources), for readers outside the cron run.
export const OSV_CONFIG_SQL = "SELECT config_json FROM sources WHERE id = 'osv'";

// Code fallbacks for sources.config_json of row "osv" (repo iron rule 5).
export const DEFAULT_ECOSYSTEMS = ["npm", "PyPI", "Go", "Packagist", "crates.io", "RubyGems"];
const DEFAULTS = {
  ecosystems: DEFAULT_ECOSYSTEMS,
  page_size: 25,
  max_pages: 4,
  backfill_days: 7,
  // MAL- ids are malicious-package reports; "Pin and monitor" is the wrong action for them.
  skip_id_prefixes: ["MAL-"],
  max_csv_rows: 200000,
  csv_base: "https://osv-vulnerabilities.storage.googleapis.com",
  api_base: "https://api.osv.dev",
  // OSV ids to re-read once (TCS-116), e.g. a record OSV withdrew after the
  // cursor passed it. Row: sources.config_json.refetch_ids of id "osv" (migration 0035).
  refetch_ids: [] as string[],
};
type OsvConfig = typeof DEFAULTS;

export interface OsvEvent {
  introduced?: string;
  fixed?: string;
  last_affected?: string;
  limit?: string;
}
export interface OsvAffected {
  package?: { ecosystem?: string; name?: string; purl?: string };
  ranges?: { type?: string; events?: OsvEvent[] }[];
  versions?: string[];
  [k: string]: unknown;
}
export interface OsvVuln {
  id: string;
  modified: string;
  published?: string;
  withdrawn?: string;
  aliases?: string[];
  summary?: string;
  details?: string;
  severity?: { type?: string; score?: string }[];
  affected?: OsvAffected[];
  references?: { type?: string; url?: string }[];
  database_specific?: Record<string, unknown>;
  [k: string]: unknown;
}

// One doc per enabled package of the record; `doc` is docs[0].doc.
// `withdrawn` is set when OSV withdrew the record (its docs match no version).
export type NormalizeResult =
  | { ok: true; doc: AdvisoryInput; docs: { source_id: string; doc: AdvisoryInput }[]; withdrawn?: true }
  | { ok: false; reason: string };

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;
const CVE = /^CVE-\d{4}-\d{4,}$/;
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
const DB_SEVERITY: Record<string, SeverityLabel> = { CRITICAL: "critical", HIGH: "high", MODERATE: "medium", LOW: "low" };

// Sort key for an RFC3339 UTC timestamp. The fraction is padded to 9 digits
// so "05Z" sorts before "05.2Z" (a raw string compare puts "." before "Z").
export function modKey(ts: string): string {
  let m = TIMESTAMP.exec(ts);
  if (!m) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) throw new Error(`invalid OSV timestamp: ${ts}`);
    m = TIMESTAMP.exec(d.toISOString())!;
  }
  return `${m[1]}.${(m[2] ?? "").padEnd(9, "0").slice(0, 9)}`;
}

function schemaTimestamp(ts: string): string | undefined {
  if (TIMESTAMP.test(ts)) return ts;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

// Cuts a list sorted by modified into pages of `size`. A page never splits a
// group of equal modified values, so a "> cursor" read can never drop a record.
export function paginate<T extends { modified: string }>(items: T[], size: number): T[][] {
  const pages: T[][] = [];
  let i = 0;
  while (i < items.length) {
    let end = Math.min(i + size, items.length);
    while (end < items.length && modKey(items[end].modified) === modKey(items[end - 1].modified)) end++;
    pages.push(items.slice(i, end));
    i = end;
  }
  return pages;
}

function versionParts(v: string): { main: string[]; pre: string } {
  const s = v.replace(/^[vV]/, "");
  const cut = s.search(/[-+]/);
  const main = cut === -1 ? s : s.slice(0, cut);
  const pre = cut === -1 || s[cut] === "+" ? "" : s.slice(cut + 1).replace(/\+.*$/, "");
  return { main: main.split("."), pre };
}

function comparePart(a: string, b: string): number {
  const ma = /^(\d*)(.*)$/.exec(a)!;
  const mb = /^(\d*)(.*)$/.exec(b)!;
  const na = ma[1] === "" ? -1 : Number(ma[1]);
  const nb = mb[1] === "" ? -1 : Number(mb[1]);
  if (na !== nb) return na < nb ? -1 : 1;
  // "0" sorts above "0rc1": a tag after the number is a pre-release.
  if (ma[2] === mb[2]) return 0;
  if (ma[2] === "") return 1;
  if (mb[2] === "") return -1;
  return ma[2] < mb[2] ? -1 : 1;
}

// Dotted numeric compare; a pre-release tag sorts below its release.
export function compareVersions(a: string, b: string): number {
  const pa = versionParts(a);
  const pb = versionParts(b);
  const n = Math.max(pa.main.length, pb.main.length);
  for (let i = 0; i < n; i++) {
    const c = comparePart(pa.main[i] ?? "0", pb.main[i] ?? "0");
    if (c !== 0) return c;
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === "") return 1;
  if (pb.pre === "") return -1;
  const xa = pa.pre.split(".");
  const xb = pb.pre.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const c = comparePart(xa[i], xb[i]);
    if (c !== 0) return c;
  }
  return 0;
}

function eventVersion(e: OsvEvent): string | undefined {
  return e.introduced ?? e.fixed ?? e.last_affected;
}

// Pairs from SEMVER / ECOSYSTEM range events, ordered by version as OSV
// evaluates them. GIT ranges carry commit hashes, not versions, and are skipped.
function rangesOf(entries: OsvAffected[]): { affected: AffectedRange[]; fixed: string[] } {
  const affected: AffectedRange[] = [];
  const fixed: string[] = [];
  for (const entry of entries) {
    for (const range of entry.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
      const events = (range.events ?? []).filter((e) => typeof eventVersion(e) === "string" && e.limit === undefined);
      for (const e of events) if (typeof e.fixed === "string" && !fixed.includes(e.fixed)) fixed.push(e.fixed);
      const sorted = events
        .map((e, i) => ({ e, i }))
        .sort((x, y) => compareVersions(eventVersion(x.e)!, eventVersion(y.e)!) || x.i - y.i)
        .map((x) => x.e);
      let open: string | undefined;
      for (const e of sorted) {
        if (e.introduced !== undefined) {
          // An introduced event while already affected changes nothing.
          if (open === undefined) open = e.introduced;
        } else if (open !== undefined) {
          affected.push(e.fixed !== undefined ? { introduced: open, fixed: e.fixed } : { introduced: open, last_affected: e.last_affected });
          open = undefined;
        }
      }
      if (open !== undefined) affected.push({ introduced: open });
    }
  }
  return { affected, fixed };
}

function severityOf(v: OsvVuln): { score?: number; label: SeverityLabel } {
  for (const s of v.severity ?? []) {
    if (typeof s.score !== "string") continue;
    const score = cvss3BaseScore(s.score);
    if (score !== undefined) return { score, label: labelFromScore(score) };
  }
  const db = v.database_specific?.severity;
  if (typeof db === "string" && DB_SEVERITY[db.toUpperCase()]) return { label: DB_SEVERITY[db.toUpperCase()] };
  return { label: "unknown" };
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(0, 200).trim();
}

function summaryOf(v: OsvVuln, component: string): string {
  if (typeof v.summary === "string" && oneLine(v.summary) !== "") return oneLine(v.summary);
  if (typeof v.details === "string") {
    const first = v.details.split(/\r?\n/).find((l) => l.trim() !== "");
    if (first) return oneLine(first);
  }
  return oneLine(`Advisory ${v.id} affects ${component}.`);
}

// The source key of the package at `index` in a record. The first package keeps
// the bare OSV id, so rows stored before TCS-46 keep their key.
export function osvSourceId(id: string, index: number, ecosystem: string, name: string): string {
  return index === 0 ? id : `${id}#${ecosystem}/${name}`;
}

// The reason normalizeOsv gives when no affected package is in an enabled
// ecosystem. The import route counts such a record as skipped.
export const NOT_ENABLED_REASON = "no affected package in a listed ecosystem";
// The reason when every enabled package is a release-scoped ecosystem with no
// release (a bare "Debian"): its range cannot be matched to a release.
export const NO_RELEASE_REASON = "no release on an OS package";

// OSV ecosystems whose suffix is a release (Alpine:v3.18, Debian:12). One
// package has a different fix per release, so each release is its own doc.
// This maps a name to code, not to a business value.
export const RELEASE_SCOPED: ReadonlySet<string> = new Set(["Alpine", "Debian"]);

// The base name of an OSV ecosystem string: the part before the first ":"
// ("Packagist:https://packages.drupal.org/8" -> "Packagist", "Debian:12" -> "Debian").
export function baseEcosystem(e: string): string {
  const i = e.indexOf(":");
  return i === -1 ? e : e.slice(0, i);
}

// The key packages are grouped by: the full OSV string for a release-scoped
// ecosystem (Debian:12), the base name for every other one. A release-scoped
// string with no release has no key.
function scopeKey(raw: string): string | undefined {
  const base = baseEcosystem(raw);
  if (!RELEASE_SCOPED.has(base)) return base;
  return raw.length > base.length + 1 ? raw : undefined;
}

export function normalizeOsv(v: OsvVuln, ecosystems: string[]): NormalizeResult {
  if (typeof v?.id !== "string" || v.id === "") return { ok: false, reason: "record has no id" };
  if (typeof v.modified !== "string") return { ok: false, reason: "record has no modified" };
  const affectedList = Array.isArray(v.affected) ? v.affected : [];
  // Distinct enabled (scope, name) pairs, in first-appearance order. The scope
  // is the base name (TCS-71), or for Alpine and Debian the full string with
  // the release (TCS-38). OSV writes some ecosystems with a suffix
  // (Packagist:https://packages.drupal.org/8): the match is on the base name;
  // the first suffixed string is kept as the qualifier.
  const packages: { scope: string; ecosystem: string; component: string; qualifier?: string }[] = [];
  let noRelease = false;
  for (const a of affectedList) {
    const raw = a.package?.ecosystem;
    const component = a.package?.name;
    if (typeof raw !== "string" || typeof component !== "string" || component === "") continue;
    const ecosystem = baseEcosystem(raw);
    if (!ecosystems.includes(ecosystem)) continue;
    const scope = scopeKey(raw);
    if (scope === undefined) {
      noRelease = true;
      continue;
    }
    let p = packages.find((x) => x.scope === scope && x.component === component);
    if (!p) packages.push((p = { scope, ecosystem, component }));
    if (p.qualifier === undefined && raw !== ecosystem) p.qualifier = raw;
  }
  if (packages.length === 0) return { ok: false, reason: noRelease ? NO_RELEASE_REASON : NOT_ENABLED_REASON };

  const modified_at = schemaTimestamp(v.modified);
  const published_at = schemaTimestamp(typeof v.published === "string" ? v.published : v.modified);
  if (!modified_at || !published_at) return { ok: false, reason: "unparseable published/modified timestamp" };
  // TCS-116: only the `withdrawn` field decides, never the summary text.
  const withdrawn_at = typeof v.withdrawn === "string" && v.withdrawn !== "" ? schemaTimestamp(v.withdrawn) ?? null : undefined;
  if (withdrawn_at === null) return { ok: false, reason: "unparseable withdrawn timestamp" };

  const ids = [v.id, ...(Array.isArray(v.aliases) ? v.aliases : [])].filter((x): x is string => typeof x === "string");
  const cve_ids = [...new Set(ids.filter((x) => CVE.test(x)))].sort();
  const ghsa_id = ids.find((x) => GHSA.test(x));
  const osvUrl = `https://osv.dev/vulnerability/${v.id}`;
  const refs = (Array.isArray(v.references) ? v.references : [])
    .map((r) => r?.url)
    .filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
  const severity = severityOf(v);

  const docs = packages.map(({ scope, ecosystem, component, qualifier }, i) => {
    const same = affectedList.filter(
      (a) => typeof a.package?.ecosystem === "string" && scopeKey(a.package.ecosystem) === scope && a.package?.name === component,
    );
    const { affected, fixed } = rangesOf(same);
    // The source key of a release doc names its release (DSA-1#Debian:12/openssl),
    // so two releases of one record never share (source, source_id).
    const source_id = osvSourceId(v.id, i, scope, component);
    const doc: AdvisoryInput = {
      cve_ids,
      ...(ghsa_id ? { ghsa_id } : {}),
      ecosystem,
      ...(qualifier !== undefined ? { ecosystem_qualifier: qualifier } : {}),
      component,
      affected,
      fixed_versions: fixed,
      severity,
      exploited: false,
      published_at,
      modified_at,
      summary: summaryOf(v, component),
      action: osvAction(component, fixed, compareVersions),
      references: [...new Set([osvUrl, ...refs])],
      sources: [{ source: "osv", source_id, url: osvUrl }],
    };
    return { source_id, doc: withdrawn_at === undefined ? doc : withdrawnDoc(doc, withdrawn_at) };
  });
  if (withdrawn_at !== undefined) return { ok: true, doc: docs[0].doc, docs, withdrawn: true };
  return { ok: true, doc: docs[0].doc, docs };
}

// The (ecosystem, component, qualifier) stored under each bare OSV id of a list.
// ?1 a JSON array of OSV ids. Drives from json_each and seeks advisory_sources by
// its primary key (source, source_id), then advisories by its primary key.
export const BARE_KEY_SQL = `SELECT s.source_id, a.ecosystem, a.component, json_extract(a.doc_json, '$.ecosystem_qualifier') AS qualifier
FROM json_each(?1) j CROSS JOIN advisory_sources s ON s.source = 'osv' AND s.source_id = j.value JOIN advisories a ON a.id = s.advisory_id`;

function suffixKey(id: string, doc: AdvisoryInput): string {
  const scope = RELEASE_SCOPED.has(doc.ecosystem) && doc.ecosystem_qualifier !== undefined ? doc.ecosystem_qualifier : doc.ecosystem;
  return `${id}#${scope}/${doc.component}`;
}

// normalizeOsv gives the bare OSV id to the first enabled package. When the
// list of enabled ecosystems grows (TCS-38), a newly enabled package can come
// first in a record, and the bare id would move to it: the stored advisory
// would be rewritten as a different package, and its own package would be
// stored again under a new advisory id. This keeps the bare id on the package
// that holds it: that doc takes the bare id and every other doc takes its
// suffixed key. If no doc is that package, no doc takes the bare id, so the
// stored row is never rewritten as a different package. One read per call.
export async function keepStoredKeys(
  db: D1Database,
  records: { id: string; docs: { source_id: string; doc: AdvisoryInput }[] }[],
): Promise<void> {
  if (records.length === 0) return;
  const { results } = await db
    .prepare(BARE_KEY_SQL)
    .bind(JSON.stringify(records.map((r) => r.id)))
    .all<{ source_id: string; ecosystem: string; component: string; qualifier: string | null }>();
  const stored = new Map(results.map((r) => [r.source_id, r]));
  for (const r of records) {
    const row = stored.get(r.id);
    if (!row) continue;
    const same = (d: AdvisoryInput) => d.ecosystem === row.ecosystem && d.component === row.component;
    const owner =
      r.docs.find((d) => same(d.doc) && (d.doc.ecosystem_qualifier ?? null) === row.qualifier) ?? r.docs.find((d) => same(d.doc));
    for (const d of r.docs) {
      const key = d === owner ? r.id : suffixKey(r.id, d.doc);
      if (key === d.source_id) continue;
      d.source_id = key;
      d.doc.sources = d.doc.sources.map((s, i) => (i === 0 ? { ...s, source_id: key } : s));
    }
  }
}

export function readConfig(raw: Record<string, unknown>): OsvConfig {
  const cfg: OsvConfig = { ...DEFAULTS };
  const posInt = (k: "page_size" | "max_pages" | "backfill_days" | "max_csv_rows") => {
    if (raw[k] === undefined) return;
    const v = raw[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`osv config: ${k} must be a positive integer`);
    cfg[k] = v;
  };
  const strList = (k: "ecosystems" | "skip_id_prefixes" | "refetch_ids", allowEmpty: boolean) => {
    if (raw[k] === undefined) return;
    const v = raw[k];
    if (!Array.isArray(v) || (!allowEmpty && v.length === 0) || !v.every((x) => typeof x === "string" && x !== "")) {
      throw new Error(`osv config: ${k} must be a list of strings`);
    }
    cfg[k] = v as string[];
  };
  const url = (k: "csv_base" | "api_base") => {
    if (raw[k] === undefined) return;
    const v = raw[k];
    if (typeof v !== "string" || !/^https?:\/\//.test(v)) throw new Error(`osv config: ${k} must be an http(s) URL`);
    cfg[k] = v.replace(/\/+$/, "");
  };
  posInt("page_size");
  posInt("max_pages");
  posInt("backfill_days");
  posInt("max_csv_rows");
  strList("ecosystems", false);
  strList("skip_id_prefixes", true);
  strList("refetch_ids", true);
  url("csv_base");
  url("api_base");
  return cfg;
}

async function run(ctx: IngestContext): Promise<RunResult> {
  const cfg = readConfig(ctx.source.config);
  const kv = ctx.env.CURSORS;
  const stored = await kv.get(CURSOR_KEY);
  const since = stored ?? new Date(ctx.now().getTime() - cfg.backfill_days * 86_400_000).toISOString();
  const sinceKey = modKey(since);

  // Merge every ecosystem list; an id in two lists keeps its newest modified.
  const latest = new Map<string, ModifiedRow>();
  for (const eco of cfg.ecosystems) {
    const rows = await listModifiedSince(ctx.fetch, cfg.csv_base, eco, sinceKey, cfg.max_csv_rows, modKey);
    for (const row of rows) {
      if (cfg.skip_id_prefixes.some((p) => row.id.startsWith(p))) continue;
      const prev = latest.get(row.id);
      if (!prev || modKey(row.modified) > modKey(prev.modified)) latest.set(row.id, row);
    }
  }
  const sorted = [...latest.values()].sort((a, b) => {
    const ka = modKey(a.modified);
    const kb = modKey(b.modified);
    return ka < kb ? -1 : ka > kb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [] };
  const write = (fetched: { rowId: string; vuln: unknown }[]) => writeRecords(ctx.env.DB, cfg.ecosystems, fetched, result);
  // TCS-116: the listed ids are re-read once, before the CSV pages.
  await refetchPass(ctx, cfg, result, write);
  for (const page of paginate(sorted, cfg.page_size).slice(0, cfg.max_pages)) {
    const fetched: { rowId: string; vuln: unknown }[] = [];
    for (const row of page) {
      // HTTP and D1 errors throw out of the run: this page's cursor is not written.
      fetched.push({ rowId: row.id, vuln: await getVuln(ctx.fetch, cfg.api_base, row.id) });
      result.fetched += 1;
    }
    await write(fetched);
    await kv.put(CURSOR_KEY, page[page.length - 1].modified);
  }
  return result;
}

// Normalizes and upserts one page of fetched records into `result`.
async function writeRecords(
  db: D1Database,
  ecosystems: string[],
  page: { rowId: string; vuln: unknown }[],
  result: RunResult,
): Promise<void> {
  const fetched = page.map(({ rowId, vuln }) => ({ rowId, vulnId: (vuln as OsvVuln).id, norm: normalizeOsv(vuln as OsvVuln, ecosystems) }));
  // One BARE_KEY_SQL read per page (TCS-85).
  await keepStoredKeys(
    db,
    fetched.flatMap(({ vulnId, norm }) => (norm.ok ? [{ id: vulnId, docs: norm.docs }] : [])),
  );
  // TCS-116: a withdrawn doc only rewrites a stored row. One read, and only
  // on a page that has a withdrawn record.
  const withdrawnKeys = fetched.flatMap(({ norm }) => (norm.ok && norm.withdrawn ? norm.docs.map((d) => d.source_id) : []));
  const stored = await storedOsvKeys(db, withdrawnKeys);
  for (const { rowId, norm } of fetched) {
    if (!norm.ok) {
      // A permanent data problem: record it and let the page complete.
      result.errors.push(`${rowId}: ${norm.reason}`);
      continue;
    }
    // One advisory per package; an invalid doc does not stop the others.
    for (const d of norm.docs) {
      if (norm.withdrawn && !stored.has(d.source_id)) {
        result.unchanged += 1;
        continue;
      }
      try {
        const outcome = await upsertAdvisory(db, d.doc, { source: "osv", source_id: d.source_id });
        if (outcome === "unchanged") result.unchanged += 1;
        else result.upserted += 1;
      } catch (err) {
        if (!(err instanceof InvalidAdvisoryError)) throw err;
        result.errors.push(`${d.source_id}: ${err.message}`);
      }
    }
  }
}

export const osv: Ingester = { id: "osv", run };
