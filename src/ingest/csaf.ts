// Shared CSAF 2.0 reader and ledger ingester for the vendor appliance sources
// (TCS-128): vendor-fortinet, vendor-cisco, vendor-paloalto.
//
// Reader: one CSAF document -> one AdvisoryInput per (CVE, catalog product).
// A product name resolves through product_aliases (lowercased) to an enabled
// product_catalog row; one alias read per document. A product with no catalog
// row is skipped (no write). source_id is "<CVE or tracking id>|<vendor:product>".
//
// Ingester: the CSAF changes.csv index ("<path>","<timestamp>") feeds a
// per-source ledger table (doc_id PK, index on (state, next_check_at)).
// Knobs are keys of sources.config_json; the code fallbacks are in DEFAULTS.
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import type { AdvisoryInput, Ingester, IngestContext, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";
import { labelFromScore } from "../schema/severity";
import type { AffectedRange, SeverityLabel } from "../schema/advisory";

const MAX_LINE = 200;
const VERSION = /^[0-9][0-9A-Za-z.+_~-]*$/;

export class CsafFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsafFormatError";
  }
}

interface Branch {
  category?: string;
  name?: string;
  product?: { product_id?: string; name?: string };
  branches?: Branch[];
}

interface LeafProduct {
  names: string[];
  version?: string;
  range: boolean;
}

interface Vuln {
  cve?: string;
  title?: string;
  product_status?: Record<string, string[] | undefined>;
  scores?: { products?: string[]; cvss_v3?: { baseScore?: unknown }; cvss_v4?: { baseScore?: unknown } }[];
  notes?: { category?: string; text?: string }[];
}

export interface CsafDoc {
  trackingId: string;
  title: string;
  url: string;
  published: string;
  modified: string;
  references: string[];
  products: Map<string, LeafProduct>;
  vulns: Vuln[];
}

const norm = (s: string) => s.trim().toLowerCase();

function walk(branches: Branch[] | undefined, path: { category: string; name: string }[], out: Map<string, LeafProduct>): void {
  for (const b of branches ?? []) {
    const here = [...path, { category: b.category ?? "", name: b.name ?? "" }];
    if (b.product?.product_id) {
      const vendor = here.find((p) => p.category === "vendor")?.name;
      const prod = [...here].reverse().find((p) => p.category === "product_name" || p.category === "product_family")?.name;
      const ver = here.find((p) => p.category === "product_version" || p.category === "product_version_range");
      const names: string[] = [];
      if (prod) {
        names.push(norm(prod));
        if (vendor) names.push(norm(`${vendor} ${prod}`));
      }
      if (b.product.name) names.push(norm(b.product.name));
      if (prod && ver && b.product.name && norm(b.product.name).endsWith(` ${norm(ver.name)}`)) {
        names.push(norm(b.product.name.slice(0, b.product.name.length - ver.name.length - 1)));
      }
      out.set(b.product.product_id, {
        names: [...new Set(names)],
        version: ver?.name,
        range: ver?.category === "product_version_range",
      });
    }
    walk(b.branches, here, out);
  }
}

/** Parse a CSAF 2.0 document. Throws CsafFormatError when it is not one. */
export function parseCsaf(body: unknown): CsafDoc {
  const d = body as { document?: Record<string, unknown>; product_tree?: { branches?: Branch[] }; vulnerabilities?: Vuln[] } | null;
  const doc = d?.document as
    | { csaf_version?: unknown; title?: unknown; tracking?: { id?: unknown; initial_release_date?: unknown; current_release_date?: unknown }; references?: { url?: unknown; category?: unknown }[] }
    | undefined;
  if (!doc || typeof doc.csaf_version !== "string" || !doc.csaf_version.startsWith("2.")) throw new CsafFormatError("not a CSAF 2.x document (document.csaf_version)");
  const t = doc.tracking;
  if (!t || typeof t.id !== "string" || typeof t.initial_release_date !== "string") throw new CsafFormatError("CSAF document has no tracking id or release date");
  if (!d?.product_tree || !Array.isArray(d.vulnerabilities)) throw new CsafFormatError("CSAF document has no product_tree or vulnerabilities");
  const products = new Map<string, LeafProduct>();
  walk(d.product_tree.branches, [], products);
  const refs = (doc.references ?? []).map((r) => r.url).filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
  const self = (doc.references ?? []).find((r) => r.category === "self" && typeof r.url === "string")?.url as string | undefined;
  return {
    trackingId: t.id,
    title: typeof doc.title === "string" ? doc.title : t.id,
    url: self ?? refs[0] ?? "",
    published: t.initial_release_date,
    modified: typeof t.current_release_date === "string" ? t.current_release_date : t.initial_release_date,
    references: [...new Set(refs)],
    products,
    vulns: d.vulnerabilities,
  };
}

/** Every lowercased product name of the document, for one alias read. */
export function aliasKeys(doc: CsafDoc): string[] {
  return [...new Set([...doc.products.values()].flatMap((p) => p.names))];
}

/**
 * A CSAF version or range string to OSV ranges. null: not a range we can read.
 * Forms: "7.4.3" (one version), "vers:<scheme>/>=A|<B", "<B", "<=B", ">=A <B", ">=A, <B".
 */
export function rangesOfVersion(text: string, range: boolean): AffectedRange[] | null {
  const s = text.trim();
  if (!range && VERSION.test(s)) return [{ introduced: s, last_affected: s }];
  let parts: string[];
  if (s.startsWith("vers:")) {
    const slash = s.indexOf("/");
    if (slash < 0) return null;
    parts = s.slice(slash + 1).split("|");
  } else {
    parts = s.split(/[\s,]+/).filter((p) => p !== "");
  }
  let lo: string | undefined;
  let hi: { fixed?: string; last_affected?: string } = {};
  for (const raw of parts) {
    const p = raw.trim();
    const m = /^(>=|<=|<|=)?\s*(.+)$/.exec(p);
    if (!m || !VERSION.test(m[2])) return null;
    const [, op, v] = m;
    if (op === ">=") lo = v;
    else if (op === "<") hi = { fixed: v };
    else if (op === "<=") hi = { last_affected: v };
    else if (parts.length === 1) return [{ introduced: v, last_affected: v }];
    else return null;
  }
  if (!hi.fixed && !hi.last_affected) return lo ? [{ introduced: lo }] : null;
  return [{ introduced: lo ?? "0", ...hi }];
}

function line(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 3)}...` : one;
}

function severityOf(v: Vuln, ids: Set<string>): { score?: number; label: SeverityLabel } {
  let best: number | undefined;
  for (const sc of v.scores ?? []) {
    if (sc.products && !sc.products.some((p) => ids.has(p))) continue;
    const s = sc.cvss_v4?.baseScore ?? sc.cvss_v3?.baseScore;
    if (typeof s === "number" && s >= 0 && s <= 10 && (best === undefined || s > best)) best = s;
  }
  return best === undefined ? { label: "unknown" } : { score: best, label: labelFromScore(best) };
}

const AFFECTED = ["known_affected", "first_affected", "last_affected"] as const;

/**
 * Advisories of one parsed document. `resolved` maps a lowercased alias to its
 * catalog id. A product with no resolved alias gives no row.
 */
export function advisoriesOf(doc: CsafDoc, resolved: Map<string, string>, source: string, warnings: string[]): { doc: AdvisoryInput; sourceId: string }[] {
  const catalogOf = (pid: string) => {
    const p = doc.products.get(pid);
    return p ? p.names.map((n) => resolved.get(n)).find((x) => x !== undefined) : undefined;
  };
  const out: { doc: AdvisoryInput; sourceId: string }[] = [];
  for (const v of doc.vulns) {
    const status = v.product_status ?? {};
    const groups = new Map<string, { ranges: AffectedRange[] | null; fixed: Set<string>; ids: Set<string> }>();
    const group = (id: string) => {
      let g = groups.get(id);
      if (!g) groups.set(id, (g = { ranges: [], fixed: new Set(), ids: new Set() }));
      return g;
    };
    for (const key of AFFECTED) {
      for (const pid of status[key] ?? []) {
        const id = catalogOf(pid);
        if (!id) continue;
        const g = group(id);
        g.ids.add(pid);
        const p = doc.products.get(pid)!;
        const r = p.version ? rangesOfVersion(p.version, p.range) : null;
        g.ranges = g.ranges === null || r === null ? null : [...g.ranges, ...r];
      }
    }
    for (const pid of status.fixed ?? []) {
      const id = catalogOf(pid);
      const ver = doc.products.get(pid)?.version;
      const g = id ? groups.get(id) : undefined;
      if (g && ver && VERSION.test(ver)) g.fixed.add(ver);
    }
    const name = v.cve ?? doc.trackingId;
    for (const [product, g] of [...groups.entries()].sort()) {
      if (g.ranges === null) warnings.push(`${source} ${doc.trackingId} ${name} ${product}: version text is not a version range; stored as check the advisory`);
      const affected = g.ranges ?? [];
      const fixed = [...new Set([...g.fixed, ...affected.map((x) => x.fixed).filter((f): f is string => f !== undefined)])].sort();
      const action =
        g.ranges === null
          ? `Check the advisory: the affected ${product} versions are given only as text.`
          : fixed.length > 0
            ? `Upgrade ${product} to ${fixed.join(" or ")} or later.`
            : `Check the advisory: no fixed ${product} version is listed.`;
      const sourceId = `${name}|${product}`;
      out.push({
        sourceId,
        doc: {
          cve_ids: v.cve ? [v.cve] : [],
          ecosystem: "product",
          component: product,
          affected,
          fixed_versions: fixed,
          severity: severityOf(v, g.ids),
          exploited: false,
          published_at: doc.published,
          modified_at: doc.modified,
          summary: line(v.title ?? doc.title),
          action: line(action),
          references: doc.references,
          sources: [{ source, source_id: sourceId, url: doc.url }],
        },
      });
    }
  }
  return out;
}

export const CSAF_RESOLVE_SQL =
  "SELECT a.alias AS alias, c.id AS id FROM json_each(?) k CROSS JOIN product_aliases a ON a.alias = k.value JOIN product_catalog c ON c.id = a.product_id WHERE c.enabled = 1";

// SQL for one ledger table. The table name comes from the ingester spec only.
export function ledgerSqlFor(table: string) {
  return {
    // doc_id PRIMARY KEY. A newer index time sends an ok/empty/failed row back to pending.
    upsertPending: `INSERT INTO ${table} (doc_id, url, updated_at, state, attempts, next_check_at) VALUES (?, ?, ?, 'pending', 0, NULL) ON CONFLICT(doc_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at, state = 'pending', attempts = 0, next_check_at = NULL, last_error = NULL WHERE excluded.updated_at > COALESCE(${table}.updated_at, '')`,
    // idx_<table>_state_next: two indexed reads instead of one OR.
    duePending: `SELECT doc_id, url, attempts FROM ${table} WHERE state = 'pending' ORDER BY next_check_at LIMIT ?`,
    dueFailed: `SELECT doc_id, url, attempts FROM ${table} WHERE state = 'failed' AND next_check_at <= ? ORDER BY next_check_at LIMIT ?`,
    setState: `UPDATE ${table} SET state = ?, attempts = ?, next_check_at = ?, last_error = ?, checked_at = ? WHERE doc_id = ?`,
  };
}

export interface CsafSourceSpec {
  id: string;
  table: string;
  indexUrl: string;
  /** Index shape the vendor publishes: CSAF changes.csv, an RSS feed with csaf:link, or a JSON advisory list. */
  indexFormat?: "csv" | "rss" | "json";
  /** Code fallback for config doc_url_base; default is the index URL. */
  docBase?: string;
}

const DEFAULTS = {
  max_docs_per_tick: 20,
  max_writes_per_tick: 200,
  max_index_rows_per_tick: 500,
  retry_after_s: 21600,
  max_attempts: 5,
};

/** CSAF changes.csv: one `"<path>","<timestamp>"` line per document. */
export function parseChanges(text: string): { path: string; time: string }[] {
  const out: { path: string; time: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*"?([^",]+)"?\s*,\s*"?([^",]+)"?\s*$/.exec(raw);
    if (m) out.push({ path: m[1], time: m[2] });
  }
  return out;
}

const xmlText = (block: string, tag: string): string | null => {
  const m = new RegExp(`<${tag}[^>]*>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${tag}>`, "i").exec(block);
  return m ? m[1].trim() : null;
};
const isoOf = (t: string): string | null => {
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** Fortinet RSS: one `<item>` per advisory; `<csaf:link>` is the CSAF document, `<pubDate>` its time. */
export function parseRssIndex(text: string): { path: string; time: string }[] {
  const out: { path: string; time: string }[] = [];
  for (const m of text.matchAll(/<item\b[\s\S]*?<\/item>/gi)) {
    const link = xmlText(m[0], "csaf:link");
    const when = xmlText(m[0], "pubDate") ?? xmlText(m[0], "dc:date") ?? xmlText(m[0], "updated");
    const time = when ? isoOf(when) : null;
    if (link && time) out.push({ path: link.replace(/&amp;/g, "&"), time });
  }
  return out;
}

/** Palo Alto JSON list: an array of `{ID, ...}`; the document is `<doc_url_base><ID>`. */
export function parseJsonIndex(text: string, timeFields: string[]): { path: string; time: string }[] {
  const body = JSON.parse(text) as unknown;
  if (!Array.isArray(body)) throw new CsafFormatError("advisory list is not a JSON array");
  const out: { path: string; time: string }[] = [];
  for (const row of body) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.ID === "string" ? r.ID : null;
    const raw = timeFields.map((f) => r[f]).find((v) => typeof v === "string") as string | undefined;
    const time = raw ? isoOf(raw) : null;
    if (id && time) out.push({ path: id, time });
  }
  return out;
}

export const JSON_INDEX_TIME_FIELDS = ["updated", "date", "published"];

const sql = (db: D1Database, retry: D1RetryOptions) => <T>(fn: () => Promise<T>) => withD1Retry(fn, retry);

export function csafIngester(spec: CsafSourceSpec): Ingester {
  return {
    id: spec.id,
    async run(ctx: IngestContext): Promise<RunResult> {
      const cfg = ctx.source.config;
      const src = ctx.source.id;
      const indexUrl = urlConfig(cfg, src, "index_url", spec.indexUrl);
      const docBase = urlConfig(cfg, src, "doc_url_base", spec.docBase ?? indexUrl);
      const format = spec.indexFormat ?? "csv";
      const maxDocs = posIntConfig(cfg, src, "max_docs_per_tick", DEFAULTS.max_docs_per_tick);
      const cap = posIntConfig(cfg, src, "max_writes_per_tick", DEFAULTS.max_writes_per_tick);
      const maxIndex = posIntConfig(cfg, src, "max_index_rows_per_tick", DEFAULTS.max_index_rows_per_tick);
      const retryAfter = posIntConfig(cfg, src, "retry_after_s", DEFAULTS.retry_after_s);
      const maxAttempts = posIntConfig(cfg, src, "max_attempts", DEFAULTS.max_attempts);
      const retry = d1RetryConfig(cfg, src);
      const cursor = typeof cfg.cursor === "string" ? cfg.cursor : "";
      const db = ctx.env.DB;
      const q = sql(db, retry);
      const L = ledgerSqlFor(spec.table);
      const now = ctx.now();
      const nowIso = now.toISOString();
      const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };

      const accept = format === "rss" ? "application/rss+xml, text/xml" : format === "json" ? "application/json" : "text/csv";
      const res = await ctx.fetch(indexUrl, { headers: { accept } });
      if (!res.ok) throw new Error(`${src} index HTTP ${res.status} for ${indexUrl}`);
      const text = await res.text();
      const entries = format === "rss" ? parseRssIndex(text) : format === "json" ? parseJsonIndex(text, JSON_INDEX_TIME_FIELDS) : parseChanges(text);
      if (entries.length === 0 && text.trim().length > 0) result.warnings!.push(`${src} index ${indexUrl}: 0 entries read as ${format}`);
      const todo = entries
        .filter((c) => c.time > cursor)
        .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
      const batch = todo.slice(0, maxIndex);
      if (todo.length > batch.length) result.incomplete = true;
      if (batch.length > 0) {
        await q(() => db.batch(batch.map((c) => db.prepare(L.upsertPending).bind(c.path, new URL(c.path, docBase).href, c.time))));
        await q(() => db.prepare("UPDATE sources SET config_json = json_set(config_json, '$.cursor', ?) WHERE id = ?").bind(batch[batch.length - 1].time, src).run());
      }

      type Due = { doc_id: string; url: string; attempts: number };
      const pending = (await q(() => db.prepare(L.duePending).bind(maxDocs).all<Due>())).results;
      const failed = pending.length < maxDocs ? (await q(() => db.prepare(L.dueFailed).bind(nowIso, maxDocs - pending.length).all<Due>())).results : [];
      const due = [...pending, ...failed];
      const setState = (row: Due, state: string, attempts: number, next: string | null, err: string | null) =>
        q(() => db.prepare(L.setState).bind(state, attempts, next, err, nowIso, row.doc_id).run());
      const fail = async (row: Due, err: string, terminal: boolean) => {
        const attempts = row.attempts + 1;
        const end = terminal || attempts >= maxAttempts;
        const next = end ? null : new Date(now.getTime() + retryAfter * 1000 * attempts).toISOString();
        await setState(row, "failed", attempts, next, err.slice(0, 500));
      };

      for (let i = 0; i < due.length; i++) {
        const row = due[i];
        if (result.upserted >= cap) {
          result.incomplete = true;
          result.deferred = due.length - i;
          break;
        }
        let body: unknown;
        try {
          const r = await ctx.fetch(row.url, { headers: { accept: "application/json" } });
          if (!r.ok) throw new Error(`HTTP ${r.status} for ${row.url}`);
          body = await r.json();
          result.fetched += 1;
        } catch (err) {
          await fail(row, String(err instanceof Error ? err.message : err), false);
          result.warnings!.push(`${src} ${row.doc_id}: fetch failed: ${String(err instanceof Error ? err.message : err)}`);
          continue;
        }
        let doc: CsafDoc;
        try {
          doc = parseCsaf(body);
        } catch (err) {
          if (!(err instanceof CsafFormatError)) throw err;
          await fail(row, err.message, true);
          result.warnings!.push(`${src} ${row.doc_id}: document does not parse: ${err.message}`);
          continue;
        }
        const keys = aliasKeys(doc);
        const resolved = keys.length
          ? new Map((await q(() => db.prepare(CSAF_RESOLVE_SQL).bind(JSON.stringify(keys)).all<{ alias: string; id: string }>())).results.map((x) => [x.alias, x.id]))
          : new Map<string, string>();
        const rows = advisoriesOf(doc, resolved, src, result.warnings!);
        if (rows.length === 0) {
          await setState(row, "empty", row.attempts, null, null);
          continue;
        }
        try {
          for (const r of rows) {
            const outcome = await q(() => upsertAdvisory(db, r.doc, { source: src, source_id: r.sourceId }));
            if (outcome === "unchanged") result.unchanged += 1;
            else result.upserted += 1;
          }
          await setState(row, "ok", 0, null, null);
        } catch (err) {
          const msg = String(err instanceof Error ? err.message : err);
          result.errors.push(`${src} ${row.doc_id}: ${msg}`);
          await fail(row, msg, false);
        }
      }
      return result;
    },
  };
}
