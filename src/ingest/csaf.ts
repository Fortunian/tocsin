// The shared CSAF 2.0 reader and ledger loop of the vendor appliance sources
// (TCS-128): vendor-fortinet, vendor-cisco, vendor-paloalto.
//
// Reader: one CSAF document -> one AdvisoryInput per (CVE, catalog product),
// ecosystem "product", component and source_id "<CVE>|<vendor:product>".
// Product names come from the product_tree branch above each leaf (category
// product_name, product_family or product), resolved through product_aliases
// with one read per document. A product with no enabled catalog row is
// skipped (no write). A leaf version that is not in the catalog comparator's
// grammar adds a warning. A product with no leaf in its grammar keeps the row
// with no range and a "check the advisory" action: it is never reported as
// clean and never dropped. Such a version also fails the comparator at check
// time (invalid_version), so a skipped leaf never reads as clean either.
//
// Leaf version forms (known_affected product ids):
//   "<name>/>=A|<=B" (Fortinet)          -> {introduced: A, last_affected: B}
//   "vers:generic/<name><X" (Palo Alto)  -> {introduced: <X major.minor>.0, fixed: X},
//     plus one {introduced: Y without hotfix, fixed: Y} per later fixed ">=Y" of that branch
//   "<version>" (Cisco service_pack)     -> {introduced: v, last_affected: v}
// Fixed versions: ">=Y" leaves of product_status.fixed ids, and ids of the form
// "<name>-<version>" in fixed / known_not_affected that are not tree leaves
// (Fortinet lists its fixed releases that way).
//
// Ledger loop (runCsafIngester): read the vendor index, put each entry newer
// than config_json.cursor in the ledger as pending, then fetch up to
// max_docs_per_tick due documents (pending, then failed with next_check_at
// due) and upsert their advisories, stopping at max_writes_per_tick.
// An index that reads 0 entries throws (a failed run); a good read stores
// sources.last_index_at and last_index_entries. result.summary states
// index_entries, new_entries, documents_fetched and advisories_written (TCS-138).
// A document that parses is ok (catalog rows written or unchanged) or empty
// (no catalog product). A fetch error is failed and retries after
// retry_after_s, up to max_attempts, then is terminal (next_check_at NULL).
// A document of an unknown format is failed terminal with a warning and 0
// advisory writes.
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import type { AdvisoryInput, IngestContext, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";
import { comparatorByName } from "../check/match";
import type { Comparator } from "../check/match/types";
import { labelFromScore } from "../schema/severity";
import type { AffectedRange, SeverityLabel } from "../schema/advisory";

export class CsafFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsafFormatError";
  }
}

export interface IndexEntry {
  doc_id: string;
  url: string;
  updated_at: string;
}

export interface ResolvedProduct {
  id: string;
  comparator: string;
}

// Code fallbacks for the config_json knobs of the 3 vendor rows (repo iron rule 5).
// Migration 0042 seeds the same values.
export const CSAF_DEFAULTS = {
  max_docs_per_tick: 20,
  max_writes_per_tick: 200,
  retry_after_s: 21600,
  max_attempts: 5,
} as const;

export const CSAF_RESOLVE_SQL =
  "SELECT a.alias AS alias, c.id AS id, c.comparator AS comparator FROM json_each(?) k CROSS JOIN product_aliases a ON a.alias = k.value JOIN product_catalog c ON c.id = a.product_id WHERE c.enabled = 1";

// The ledger statements of one table. The table name comes from the vendor
// ingester constant only, never from a request or a DB value.
export function ledgerStatements(table: string) {
  return {
    // PRIMARY KEY (doc_id). A newer index time puts an ok/empty/failed row back to pending.
    enqueue: `INSERT INTO ${table} (doc_id, url, updated_at, state, attempts) VALUES (?, ?, ?, 'pending', 0) ON CONFLICT(doc_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at, state = 'pending', attempts = 0, next_check_at = NULL, last_error = NULL WHERE excluded.updated_at > COALESCE(${table}.updated_at, '')`,
    // idx_<table>_state_next (state = 'pending').
    duePending: `SELECT doc_id, url, attempts FROM ${table} WHERE state = 'pending' LIMIT ?`,
    // idx_<table>_state_next (state = 'failed' AND next_check_at <= ?, in index order).
    dueFailed: `SELECT doc_id, url, attempts FROM ${table} WHERE state = 'failed' AND next_check_at <= ? ORDER BY next_check_at LIMIT ?`,
    // PRIMARY KEY (doc_id).
    mark: `UPDATE ${table} SET state = ?, attempts = ?, next_check_at = ?, last_error = ?, checked_at = ? WHERE doc_id = ?`,
  };
}

export const SET_CURSOR_SQL = "UPDATE sources SET config_json = json_set(config_json, '$.cursor', ?) WHERE id = ?";
// TCS-138: the time and entry count of the last index read that gave at least
// 1 entry. PRIMARY KEY (id).
export const SET_INDEX_READ_SQL = "UPDATE sources SET last_index_at = ?, last_index_entries = ? WHERE id = ?";

const MAX_LINE = 200;
const NUMERIC = /^\d+(?:\.\d+)*$/;

interface Branch {
  category?: string;
  name?: string;
  branches?: Branch[];
  product?: { product_id?: string; name?: string };
}

interface Leaf {
  vendor: string;
  product: string;
  version: string;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

function line(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 3)}...` : one;
}

function isoTime(s: unknown): string {
  if (typeof s !== "string") return "";
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

// Every product_tree leaf by product id. Two leaves can share one id (Palo Alto).
function leavesOf(tree: unknown): Map<string, Leaf[]> {
  const out = new Map<string, Leaf[]>();
  const walk = (bs: Branch[] | undefined, vendor: string, product: string) => {
    for (const b of bs ?? []) {
      const name = typeof b.name === "string" ? b.name : "";
      const v = b.category === "vendor" ? name : vendor;
      const p = b.category === "product_name" || b.category === "product_family" || b.category === "product" ? name : product;
      const pid = b.product?.product_id;
      if (typeof pid === "string" && b.category !== "vendor") {
        const list = out.get(pid) ?? [];
        list.push({ vendor: v, product: p, version: name });
        out.set(pid, list);
      }
      walk(b.branches, v, p);
    }
  };
  walk((tree as { branches?: Branch[] } | null)?.branches, "", "");
  return out;
}

// The alias keys a leaf's product can resolve by: the name, and vendor + name.
export function productKeys(vendor: string, product: string): string[] {
  const keys = [norm(product)];
  if (vendor) {
    const v = norm(vendor).replace(/ psirt$/, "");
    if (!keys[0].startsWith(v)) keys.push(`${v} ${keys[0]}`);
  }
  return keys.filter((k) => k !== "");
}

// The version text of a leaf name without its product prefix.
function versionText(leaf: Leaf): string {
  let v = leaf.version.trim();
  if (v.startsWith("vers:")) return v;
  const p = leaf.product.trim();
  if (p && v.startsWith(`${p}/`)) v = v.slice(p.length + 1);
  else if (p && v.startsWith(`${p} `)) v = v.slice(p.length + 1);
  return v.trim();
}

interface VersParts {
  lt?: string;
  ge?: string;
}

function versOf(text: string): VersParts | null {
  const m = /^vers:[a-z]+\/(.*)$/.exec(text);
  if (!m) return null;
  const body = m[1];
  const cut = body.search(/(<=|>=|<|>|=)/);
  if (cut < 0) return null;
  const out: VersParts = {};
  for (const c of body.slice(cut).split("|")) {
    const x = /^(<|>=)\s*(.+)$/.exec(c.trim());
    if (!x) return null;
    if (x[1] === "<") out.lt = x[2].trim();
    else out.ge = x[2].trim();
  }
  return out;
}

const branchOf = (v: string) => v.split(/[.-]/).slice(0, 2).join(".");
const releaseOf = (v: string) => v.replace(/-h\d+$/, "");

// One affected leaf -> its ranges, or null when the text is not a version range.
function rangesOfLeaf(text: string, fixedPoints: string[], cmp: Comparator): AffectedRange[] | null {
  const vers = versOf(text);
  if (vers) {
    if (vers.lt === undefined || !cmp.valid(vers.lt)) return null;
    const x = vers.lt;
    const out: AffectedRange[] = [{ introduced: `${branchOf(x)}.0`, fixed: x }];
    for (const y of fixedPoints) {
      if (branchOf(y) === branchOf(x) && cmp.valid(y) && cmp.compare(y, x) > 0 && releaseOf(y) !== y && cmp.valid(releaseOf(y))) {
        out.push({ introduced: releaseOf(y), fixed: y });
      }
    }
    return out;
  }
  const range = /^>=\s*(\S+)\s*\|\s*<=\s*(\S+)$/.exec(text);
  if (range) return cmp.valid(range[1]) && cmp.valid(range[2]) ? [{ introduced: range[1], last_affected: range[2] }] : null;
  return cmp.valid(text) ? [{ introduced: text, last_affected: text }] : null;
}

function severityOf(vuln: Record<string, unknown>): { score?: number; label: SeverityLabel } {
  const scores = Array.isArray(vuln.scores) ? (vuln.scores as Record<string, { baseScore?: unknown }>[]) : [];
  for (const kind of ["cvss_v4", "cvss_v3"]) {
    for (const s of scores) {
      const b = s[kind]?.baseScore;
      if (typeof b === "number" && b >= 0 && b <= 10) return { score: b, label: labelFromScore(b) };
    }
  }
  return { label: "unknown" };
}

function urlsOf(refs: unknown): { url: string; self: boolean }[] {
  return (Array.isArray(refs) ? (refs as { url?: unknown; category?: unknown }[]) : [])
    .filter((r) => typeof r.url === "string" && /^https?:\/\//.test(r.url))
    .map((r) => ({ url: r.url as string, self: r.category === "self" }));
}

export interface ParsedCsaf {
  trackingId: string;
  // Every alias key the document names, for the one resolve read.
  keys: string[];
  build(resolved: Map<string, ResolvedProduct>, source: string, docUrl: string, warnings: string[]): { doc: AdvisoryInput; sourceId: string }[];
}

// Throws CsafFormatError when the document is not CSAF 2.x with a tree and vulnerabilities.
export function parseCsaf(body: unknown): ParsedCsaf {
  const b = body as { document?: Record<string, unknown>; product_tree?: unknown; vulnerabilities?: unknown } | null;
  const document = b?.document;
  const version = document?.csaf_version;
  const tracking = document?.tracking as Record<string, unknown> | undefined;
  if (!document || (version !== "2.0" && version !== "2.1") || typeof tracking?.id !== "string" || !b?.product_tree || !Array.isArray(b.vulnerabilities)) {
    throw new CsafFormatError("not a CSAF 2.x document with tracking.id, product_tree and vulnerabilities");
  }
  const trackingId = tracking.id;
  const leaves = leavesOf(b.product_tree);
  const vulns = b.vulnerabilities as Record<string, unknown>[];
  const keySet = new Set<string>();
  for (const list of leaves.values()) for (const l of list) for (const k of productKeys(l.vendor, l.product)) keySet.add(k);
  const productNames = new Set<string>();
  for (const list of leaves.values()) for (const l of list) if (l.product) productNames.add(l.product);

  return {
    trackingId,
    keys: [...keySet],
    build(resolved, source, docUrl, warnings) {
      const resolveLeaf = (l: Leaf) => productKeys(l.vendor, l.product).map((k) => resolved.get(k)).find((x) => x !== undefined);
      const resolveName = (name: string) => resolved.get(norm(name)) ?? [...leaves.values()].flat().filter((l) => l.product === name).map(resolveLeaf).find((x) => x !== undefined);
      const published = isoTime(tracking.initial_release_date) || isoTime(tracking.current_release_date);
      const modified = isoTime(tracking.current_release_date) || published;
      const docRefs = urlsOf(document.references);
      const out: { doc: AdvisoryInput; sourceId: string }[] = [];
      for (const vuln of vulns) {
        const cve = vuln.cve;
        if (typeof cve !== "string") continue;
        const status = (vuln.product_status ?? {}) as Record<string, unknown>;
        const ids = (k: string) => (Array.isArray(status[k]) ? (status[k] as unknown[]).filter((x): x is string => typeof x === "string") : []);
        // Fixed points per catalog product.
        const fixedBy = new Map<string, Set<string>>();
        const addFixed = (pid: string, v: string) => {
          const s = fixedBy.get(pid) ?? new Set<string>();
          s.add(v);
          fixedBy.set(pid, s);
        };
        for (const pid of [...ids("fixed"), ...ids("known_not_affected")]) {
          const ls = leaves.get(pid);
          if (ls) {
            for (const l of ls) {
              const p = resolveLeaf(l);
              const ge = versOf(versionText(l))?.ge;
              if (p && ge && comparatorByName(p.comparator)?.valid(ge) && ids("fixed").includes(pid)) addFixed(p.id, ge);
            }
            continue;
          }
          for (const name of productNames) {
            if (!pid.startsWith(`${name}-`)) continue;
            const v = pid.slice(name.length + 1);
            const p = resolveName(name);
            if (p && comparatorByName(p.comparator)?.valid(v)) addFixed(p.id, v);
          }
        }
        // null: no leaf of the product is a version range in its comparator grammar.
        const byProduct = new Map<string, AffectedRange[] | null>();
        const badLeaves = new Map<string, string[]>();
        for (const pid of ids("known_affected")) {
          for (const l of leaves.get(pid) ?? []) {
            const p = resolveLeaf(l);
            if (!p) continue;
            const cmp = comparatorByName(p.comparator);
            const text = versionText(l);
            if (!cmp || (versOf(text)?.ge !== undefined && versOf(text)?.lt === undefined)) continue;
            const ranges = rangesOfLeaf(text, [...(fixedBy.get(p.id) ?? [])], cmp);
            if (ranges === null) {
              (badLeaves.get(p.id) ?? badLeaves.set(p.id, []).get(p.id)!).push(text);
              if (!byProduct.has(p.id)) byProduct.set(p.id, null);
              continue;
            }
            byProduct.set(p.id, [...(byProduct.get(p.id) ?? []), ...ranges]);
          }
        }
        const refs = [...docRefs, ...urlsOf(vuln.references)];
        const selfUrl = refs.find((r) => r.self)?.url ?? docUrl;
        const title = typeof vuln.title === "string" ? vuln.title : typeof document.title === "string" ? document.title : `${trackingId} ${cve}`;
        for (const [product, ranges] of [...byProduct.entries()].sort()) {
          const bad = badLeaves.get(product) ?? [];
          if (ranges === null) warnings.push(`${trackingId} ${cve} ${product}: version text is not a version range; stored as check the advisory`);
          else if (bad.length > 0) warnings.push(`${trackingId} ${cve} ${product}: ${bad.length} affected version(s) outside the version grammar (${bad.slice(0, 3).join(", ")}); a check of such a version reports invalid_version`);
          const affected = ranges ?? [];
          const cmp = comparatorByName(resolved.get(product)?.comparator ?? [...resolved.values()].find((r) => r.id === product)?.comparator ?? "");
          const pool = new Set<string>([...(fixedBy.get(product) ?? []), ...affected.map((x) => x.fixed).filter((f): f is string => f !== undefined)]);
          const fixed = [...pool].sort((x, y) => (cmp ? cmp.compare(x, y) : x < y ? -1 : 1));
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
              severity: severityOf(vuln),
              exploited: false,
              published_at: published,
              modified_at: modified,
              summary: line(title),
              action: line(action),
              references: [...new Set([docUrl, ...refs.map((r) => r.url)])],
              sources: [{ source, source_id: sourceId, url: selfUrl }],
            },
          });
        }
      }
      return out;
    },
  };
}

export async function resolveProducts(db: D1Database, keys: string[], retry: D1RetryOptions): Promise<Map<string, ResolvedProduct>> {
  if (keys.length === 0) return new Map();
  const { results } = await withD1Retry(
    () => db.prepare(CSAF_RESOLVE_SQL).bind(JSON.stringify([...new Set(keys)])).all<{ alias: string; id: string; comparator: string }>(),
    retry,
  );
  return new Map(results.map((r) => [r.alias, { id: r.id, comparator: r.comparator }]));
}

export interface CsafVendor {
  source: string;
  table: string;
  indexUrl: string;
  // Reads the vendor index body into entries, newest or oldest first.
  readIndex(text: string, cfg: Record<string, unknown>, sourceId: string): IndexEntry[];
}

interface DueRow {
  doc_id: string;
  url: string;
  attempts: number;
}

const ENQUEUE_BATCH = 100;

export async function runCsafIngester(vendor: CsafVendor, ctx: IngestContext): Promise<RunResult> {
  const cfg = ctx.source.config;
  const id = ctx.source.id;
  const indexUrl = urlConfig(cfg, id, "index_url", vendor.indexUrl);
  const maxDocs = posIntConfig(cfg, id, "max_docs_per_tick", CSAF_DEFAULTS.max_docs_per_tick);
  const cap = posIntConfig(cfg, id, "max_writes_per_tick", CSAF_DEFAULTS.max_writes_per_tick);
  const retryAfter = posIntConfig(cfg, id, "retry_after_s", CSAF_DEFAULTS.retry_after_s);
  const maxAttempts = posIntConfig(cfg, id, "max_attempts", CSAF_DEFAULTS.max_attempts);
  const retry = d1RetryConfig(cfg, id);
  const cursor = typeof cfg.cursor === "string" ? cfg.cursor : "";
  const db = ctx.env.DB;
  const sql = ledgerStatements(vendor.table);
  const now = ctx.now();
  const nowIso = now.toISOString();
  const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };

  const res = await ctx.fetch(indexUrl);
  if (!res.ok) throw new Error(`${id} index HTTP ${res.status} for ${indexUrl}`);
  // TCS-138: an index that reads 0 entries (an HTML error page, an empty
  // channel) is a failed run, never an ok run that found nothing new.
  const read = vendor.readIndex(await res.text(), cfg, id);
  if (read.length === 0) throw new Error(`${id} index read 0 entries from ${indexUrl}`);
  await withD1Retry(() => db.prepare(SET_INDEX_READ_SQL).bind(nowIso, read.length, id).run(), retry);
  const entries = read.filter((e) => e.updated_at > cursor);
  for (let i = 0; i < entries.length; i += ENQUEUE_BATCH) {
    const stmts = entries.slice(i, i + ENQUEUE_BATCH).map((e) => db.prepare(sql.enqueue).bind(e.doc_id, e.url, e.updated_at));
    await withD1Retry(() => db.batch(stmts), retry);
  }
  const newest = entries.reduce((m, e) => (e.updated_at > m ? e.updated_at : m), cursor);
  if (newest !== cursor) await withD1Retry(() => db.prepare(SET_CURSOR_SQL).bind(newest, id).run(), retry);

  const pending = (await withD1Retry(() => db.prepare(sql.duePending).bind(maxDocs).all<DueRow>(), retry)).results;
  const failed =
    pending.length < maxDocs ? (await withD1Retry(() => db.prepare(sql.dueFailed).bind(nowIso, maxDocs - pending.length).all<DueRow>(), retry)).results : [];
  const due = [...pending, ...failed];
  const mark = (row: DueRow, state: string, attempts: number, next: string | null, error: string | null) =>
    withD1Retry(() => db.prepare(sql.mark).bind(state, attempts, next, error, nowIso, row.doc_id).run(), retry);

  for (let i = 0; i < due.length; i++) {
    const row = due[i];
    if (result.upserted >= cap) {
      result.incomplete = true;
      result.deferred = due.length - i;
      break;
    }
    let parsed: ParsedCsaf;
    try {
      const r = await ctx.fetch(row.url, { headers: { accept: "application/json" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const body = await r.json();
      result.fetched += 1;
      parsed = parseCsaf(body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof CsafFormatError) {
        result.warnings!.push(`${row.doc_id}: ${msg}`);
        await mark(row, "failed", row.attempts + 1, null, line(msg));
      } else {
        const attempts = row.attempts + 1;
        const next = attempts >= maxAttempts ? null : new Date(now.getTime() + retryAfter * 1000).toISOString();
        result.errors.push(`${row.doc_id}: ${msg}`);
        await mark(row, "failed", attempts, next, line(msg));
      }
      continue;
    }
    const resolved = await resolveProducts(db, parsed.keys, retry);
    const docs = parsed.build(resolved, id, row.url, result.warnings!);
    let stopped = false;
    for (const { doc, sourceId } of docs) {
      if (result.upserted >= cap) {
        stopped = true;
        break;
      }
      const outcome = await withD1Retry(() => upsertAdvisory(db, doc, { source: id, source_id: sourceId }), retry);
      if (outcome === "unchanged") result.unchanged += 1;
      else result.upserted += 1;
    }
    if (stopped) {
      result.incomplete = true;
      result.deferred = due.length - i;
      break;
    }
    await mark(row, docs.length > 0 ? "ok" : "empty", row.attempts, null, null);
  }
  result.summary = `index_entries=${read.length} new_entries=${entries.length} documents_fetched=${result.fetched} advisories_written=${result.upserted}`;
  console.log(JSON.stringify({ source: id, index_entries: read.length, new_entries: entries.length, indexed: entries.length, due: due.length, fetched: result.fetched, upserted: result.upserted, unchanged: result.unchanged, cursor: newest }));
  return result;
}
