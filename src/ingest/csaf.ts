// The shared CSAF 2.0 reader and ingester loop (TCS-128) for the vendor
// appliance sources vendor-fortinet, vendor-cisco and vendor-paloalto.
//
// Index: the provider's changes.csv ("<path>","<timestamp>" per line). Rows
// newer than config_json.cursor go into the source's ledger table as
// `pending`. Each tick reads at most max_docs_per_tick due ledger rows
// (pending, or failed with a due next_check_at), fetches the document,
// parses it and upserts one advisory per (CVE, resolved catalog product).
//
// Resolution: product names of the product_tree (lowercased, and
// "<vendor> <product>") go through one alias read per document
// (product_aliases PK, product_catalog PK, enabled only). A product with no
// enabled catalog row is skipped: no write.
//
// Version names of a leaf branch (product_version or product_version_range):
//   vers:<scheme>/>=A|<B     -> {introduced A, fixed B}   (<=B -> last_affected)
//   <X                       -> {introduced "0", fixed X}
//   >=A <B, >=A <=B          -> as vers:
//   a single version         -> {introduced v, last_affected v}
// Any other text: the advisory is stored with affected [] and a "check the
// advisory" action, plus a warning. It is never dropped and never clean.
// fixed_versions: the version names of the product_status.fixed leaves.
//
// Ledger states: ok (parsed, writes or unchanged), empty (parsed, no catalog
// product), failed (fetch error: retried after retry_after_s until
// max_attempts; unknown format: terminal, next_check_at NULL).
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry, type D1RetryOptions } from "./d1-retry";
import { labelFromScore } from "../schema/severity";
import type { AffectedRange, SeverityLabel } from "../schema/advisory";
import type { AdvisoryInput, IngestContext, Ingester, RunResult } from "./types";
import { upsertAdvisory } from "./upsert";
import { LEDGER_TABLES } from "./ledgers";

export const CSAF_RESOLVE_SQL =
  "SELECT a.alias AS alias, c.id AS id FROM json_each(?) k CROSS JOIN product_aliases a ON a.alias = k.value JOIN product_catalog c ON c.id = a.product_id WHERE c.enabled = 1";

// Table names come only from LEDGER_TABLES (never from a request or a DB value).
export function ledgerQueries(table: string) {
  return {
    // PRIMARY KEY (doc_id).
    enqueue: `INSERT INTO ${table} (doc_id, url, updated_at, state, attempts, next_check_at) VALUES (?, ?, ?, 'pending', 0, ?) ON CONFLICT(doc_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at, state = 'pending', attempts = 0, next_check_at = excluded.next_check_at, last_error = NULL`,
    // idx_<table>_state_next (state, next_check_at): two index range seeks, bounded.
    due: `SELECT doc_id, url, attempts FROM ${table} WHERE state IN ('pending', 'failed') AND next_check_at <= ? ORDER BY next_check_at LIMIT ?`,
    // PRIMARY KEY (doc_id).
    mark: `UPDATE ${table} SET state = ?, attempts = ?, next_check_at = ?, last_error = ?, checked_at = ? WHERE doc_id = ?`,
  };
}

export const SET_CURSOR_SQL = "UPDATE sources SET config_json = json_set(config_json, '$.cursor', ?) WHERE id = ?";

export class CsafFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsafFormatError";
  }
}

const MAX_LINE = 200;
const VERSION = /^[0-9][0-9A-Za-z.+_~-]*$/;
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const line = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 3)}...` : one;
};

interface Branch {
  category?: string;
  name?: string;
  product?: { product_id?: string; name?: string };
  branches?: Branch[];
}

interface Leaf {
  vendor: string;
  product: string;
  version: string;
}

// Each leaf product_id with its vendor, product name and version text.
export function leavesOf(doc: unknown): Map<string, Leaf> {
  const d = doc as { document?: { csaf_version?: unknown }; product_tree?: { branches?: unknown } } | null;
  if (typeof d?.document?.csaf_version !== "string" || !Array.isArray(d.product_tree?.branches)) {
    throw new CsafFormatError("not a CSAF document: no document.csaf_version or product_tree.branches");
  }
  const out = new Map<string, Leaf>();
  const walk = (bs: Branch[], vendor: string, product: string) => {
    for (const b of bs) {
      const name = typeof b.name === "string" ? b.name : "";
      const v = b.category === "vendor" ? name : vendor;
      const p = b.category === "product_name" ? name : product;
      if ((b.category === "product_version" || b.category === "product_version_range") && typeof b.product?.product_id === "string") {
        out.set(b.product.product_id, { vendor: v, product: p, version: name });
      }
      if (Array.isArray(b.branches)) walk(b.branches, v, p);
    }
  };
  walk(d.product_tree!.branches as Branch[], "", "");
  return out;
}

export function keysOfLeaf(l: Leaf): string[] {
  const keys = [norm(l.product)];
  if (l.vendor) keys.push(norm(`${l.vendor} ${l.product}`));
  return keys.filter((k) => k !== "");
}

// One version name as ranges, or null when it is free text.
export function rangeOf(text: string): AffectedRange[] | null {
  let t = text.trim();
  if (VERSION.test(t)) return [{ introduced: t, last_affected: t }];
  const vers = /^vers:[a-z0-9.-]+\/(.+)$/i.exec(t);
  if (vers) t = vers[1].replace(/\|/g, " ");
  const parts = t.split(/\s+/).filter(Boolean);
  let introduced: string | undefined;
  let fixed: string | undefined;
  let last: string | undefined;
  for (const p of parts) {
    const m = /^(>=|<=|<)(.+)$/.exec(p);
    if (!m || !VERSION.test(m[2])) return null;
    if (m[1] === ">=") introduced = m[2];
    else if (m[1] === "<") fixed = m[2];
    else last = m[2];
  }
  if (parts.length === 0 || (fixed === undefined && last === undefined)) return null;
  if (fixed !== undefined && last !== undefined) return null;
  const r: AffectedRange = { introduced: introduced ?? "0" };
  if (fixed !== undefined) r.fixed = fixed;
  else r.last_affected = last;
  return [r];
}

interface CsafVuln {
  cve?: string;
  product_status?: { known_affected?: string[]; fixed?: string[]; first_fixed?: string[] };
  scores?: { cvss_v3?: { baseScore?: unknown } }[];
  notes?: { category?: string; text?: string }[];
}

function severityOf(v: CsafVuln): { score?: number; label: SeverityLabel } {
  for (const s of v.scores ?? []) {
    const b = s.cvss_v3?.baseScore;
    if (typeof b === "number" && b >= 0 && b <= 10) return { score: b, label: labelFromScore(b) };
  }
  return { label: "unknown" };
}

// Advisories of one parsed document. `resolved` maps alias -> catalog id.
export function docsOfCsaf(
  doc: unknown,
  leaves: Map<string, Leaf>,
  resolved: Map<string, string>,
  source: string,
  warnings: string[],
): { doc: AdvisoryInput; sourceId: string }[] {
  const d = doc as {
    document?: { title?: string; tracking?: { initial_release_date?: string; current_release_date?: string; id?: string }; references?: { url?: string }[] };
    vulnerabilities?: CsafVuln[];
  };
  const productOf = (pid: string): string | undefined => {
    const l = leaves.get(pid);
    return l ? keysOfLeaf(l).map((k) => resolved.get(k)).find((x) => x !== undefined) : undefined;
  };
  const tracking = d.document?.tracking ?? {};
  const published = tracking.initial_release_date ?? tracking.current_release_date ?? "";
  const modified = tracking.current_release_date ?? published;
  const refs = (d.document?.references ?? []).map((r) => r.url).filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
  const url = refs[0];
  const out: { doc: AdvisoryInput; sourceId: string }[] = [];
  for (const v of Array.isArray(d.vulnerabilities) ? d.vulnerabilities : []) {
    if (typeof v.cve !== "string") continue;
    const byProduct = new Map<string, { ranges: AffectedRange[] | null; fixed: Set<string> }>();
    const entry = (p: string) => {
      let e = byProduct.get(p);
      if (!e) byProduct.set(p, (e = { ranges: [], fixed: new Set() }));
      return e;
    };
    for (const pid of v.product_status?.known_affected ?? []) {
      const p = productOf(pid);
      if (!p) continue;
      const e = entry(p);
      const r = rangeOf(leaves.get(pid)!.version);
      e.ranges = e.ranges === null || r === null ? null : [...e.ranges, ...r];
    }
    for (const pid of [...(v.product_status?.fixed ?? []), ...(v.product_status?.first_fixed ?? [])]) {
      const p = productOf(pid);
      if (!p) continue;
      const ver = leaves.get(pid)!.version.trim();
      if (VERSION.test(ver)) entry(p).fixed.add(ver);
    }
    const summary = v.notes?.find((n) => n.category === "description")?.text ?? d.document?.title ?? v.cve;
    for (const [product, e] of [...byProduct.entries()].sort()) {
      if (e.ranges === null) warnings.push(`${v.cve} ${product}: version text is not a version range; stored as check the advisory`);
      const fixed = [...new Set([...e.fixed, ...(e.ranges ?? []).map((r) => r.fixed).filter((f): f is string => f !== undefined)])].sort();
      const action =
        e.ranges === null
          ? `Check the advisory: the affected ${product} versions are given only as text.`
          : fixed.length > 0
            ? `Upgrade ${product} to ${fixed.join(" or ")} or later.`
            : `Check the advisory: no fixed ${product} version is listed.`;
      const sourceId = `${v.cve}|${product}`;
      out.push({
        sourceId,
        doc: {
          cve_ids: [v.cve],
          ecosystem: "product",
          component: product,
          affected: e.ranges ?? [],
          fixed_versions: fixed,
          severity: severityOf(v),
          exploited: false,
          published_at: published,
          modified_at: modified,
          summary: line(summary),
          action: line(action),
          references: [...new Set(refs)],
          sources: [{ source, source_id: sourceId, url: url ?? `https://www.cve.org/CVERecord?id=${v.cve}` }],
        },
      });
    }
  }
  return out;
}

// changes.csv: "<path>","<timestamp>" per line, any order.
export function indexOf(text: string): { path: string; updated: string }[] {
  const out: { path: string; updated: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^"?([^",]+)"?\s*,\s*"?([^",]+)"?\s*$/.exec(raw.trim());
    if (m && /\.json$/.test(m[1])) out.push({ path: m[1], updated: m[2] });
  }
  return out.sort((a, b) => (a.updated < b.updated ? -1 : a.updated > b.updated ? 1 : a.path < b.path ? -1 : 1));
}

async function resolve(db: D1Database, keys: string[], retry: D1RetryOptions): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const { results } = await withD1Retry(() => db.prepare(CSAF_RESOLVE_SQL).bind(JSON.stringify([...new Set(keys)])).all<{ alias: string; id: string }>(), retry);
  return new Map(results.map((r) => [r.alias, r.id]));
}

export interface CsafSourceDefaults {
  index_url: string;
  doc_url_base: string;
}

// Code fallbacks for sources.config_json knobs (seeded by migration 0042).
export const CSAF_KNOB_DEFAULTS = { max_docs_per_tick: 20, max_writes_per_tick: 200, retry_after_s: 21600, max_attempts: 5 } as const;

export function makeCsafIngester(id: string, defaults: CsafSourceDefaults): Ingester {
  return {
    id,
    async run(ctx: IngestContext): Promise<RunResult> {
      const cfg = ctx.source.config;
      const src = ctx.source.id;
      const indexUrl = urlConfig(cfg, src, "index_url", defaults.index_url);
      const base = urlConfig(cfg, src, "doc_url_base", defaults.doc_url_base);
      const maxDocs = posIntConfig(cfg, src, "max_docs_per_tick", CSAF_KNOB_DEFAULTS.max_docs_per_tick);
      const cap = posIntConfig(cfg, src, "max_writes_per_tick", CSAF_KNOB_DEFAULTS.max_writes_per_tick);
      const retryAfter = posIntConfig(cfg, src, "retry_after_s", CSAF_KNOB_DEFAULTS.retry_after_s);
      const maxAttempts = posIntConfig(cfg, src, "max_attempts", CSAF_KNOB_DEFAULTS.max_attempts);
      const retry = d1RetryConfig(cfg, src);
      const cursor = typeof cfg.cursor === "string" ? cfg.cursor : "";
      const table = LEDGER_TABLES[id];
      if (!table) throw new Error(`${id}: no ledger table`);
      const q = ledgerQueries(table);
      const db = ctx.env.DB;
      const now = ctx.now().toISOString();
      const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };

      const res = await ctx.fetch(indexUrl, { headers: { accept: "text/csv" } });
      if (!res.ok) throw new Error(`${id} index HTTP ${res.status}`);
      const fresh = indexOf(await res.text()).filter((r) => r.updated > cursor);
      const batch = fresh.slice(0, cap);
      for (let i = 0; i < batch.length; i += 50) {
        const stmts = batch.slice(i, i + 50).map((r) => db.prepare(q.enqueue).bind(r.path, new URL(r.path, base).toString(), r.updated, now));
        await withD1Retry(() => db.batch(stmts), retry);
      }
      if (batch.length > 0) await withD1Retry(() => db.prepare(SET_CURSOR_SQL).bind(batch[batch.length - 1].updated, src).run(), retry);
      if (fresh.length > batch.length) result.incomplete = true;

      const { results: due } = await withD1Retry(() => db.prepare(q.due).bind(now, maxDocs).all<{ doc_id: string; url: string; attempts: number }>(), retry);
      let writes = 0;
      for (let i = 0; i < due.length; i++) {
        const row = due[i];
        if (writes >= cap) {
          result.incomplete = true;
          result.deferred = due.length - i;
          break;
        }
        const mark = (state: string, attempts: number, next: string | null, err: string | null) =>
          withD1Retry(() => db.prepare(q.mark).bind(state, attempts, next, err, now, row.doc_id).run(), retry);
        let body: unknown;
        try {
          const r = await ctx.fetch(row.url, { headers: { accept: "application/json" } });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          body = await r.json();
        } catch (err) {
          const attempts = row.attempts + 1;
          const next = attempts >= maxAttempts ? null : new Date(ctx.now().getTime() + retryAfter * 1000).toISOString();
          const msg = err instanceof Error ? err.message : String(err);
          await mark("failed", attempts, next, msg);
          result.warnings!.push(`${row.doc_id}: fetch failed (${msg})`);
          continue;
        }
        result.fetched += 1;
        let leaves: Map<string, Leaf>;
        try {
          leaves = leavesOf(body);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await mark("failed", row.attempts + 1, null, msg);
          result.warnings!.push(`${row.doc_id}: document does not parse (${msg})`);
          continue;
        }
        const resolved = await resolve(db, [...leaves.values()].flatMap(keysOfLeaf), retry);
        const docs = docsOfCsaf(body, leaves, resolved, id, result.warnings!);
        for (const { doc, sourceId } of docs) {
          const outcome = await withD1Retry(() => upsertAdvisory(db, doc, { source: id, source_id: sourceId }), retry);
          if (outcome === "unchanged") result.unchanged += 1;
          else {
            result.upserted += 1;
            writes += 1;
          }
        }
        await mark(docs.length > 0 ? "ok" : "empty", row.attempts + 1, null, null);
      }
      console.log(JSON.stringify({ source: src, fetched: result.fetched, upserted: result.upserted, unchanged: result.unchanged, queued: batch.length }));
      return result;
    },
  };
}
