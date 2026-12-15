// TCS-128 test helpers. The CSAF documents here are SYNTHETIC, shaped after
// the CSAF 2.0 spec: T1 could not fetch the live feeds (egress proxy 403).
// Each test owns its ledger table rows, source row and catalog rows (unique ids).
import { env } from "cloudflare:workers";
import type { IngestContext } from "../../src/ingest/types";
import type { Advisory } from "../../src/schema/advisory";

export async function ensureLedger(table: string): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${table} (doc_id TEXT PRIMARY KEY, url TEXT NOT NULL, updated_at TEXT, state TEXT NOT NULL CHECK (state IN ('ok','empty','pending','failed')), attempts INTEGER NOT NULL DEFAULT 0, next_check_at TEXT, last_error TEXT, checked_at TEXT)`,
  ).run();
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_${table}_state_next ON ${table} (state, next_check_at)`).run();
}

export async function ensureProduct(id: string, comparator: string, aliases: string[]): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'appliance', ?, 1, '2026-12-15T00:00:00Z')").bind(id, id, comparator).run();
  for (const a of [id, ...aliases]) await env.DB.prepare("INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES (?, ?)").bind(a, id).run();
}

let seq = 0;
export async function newSource(kind: string): Promise<string> {
  seq += 1;
  const id = `${kind}-test-${seq}-${Math.random().toString(36).slice(2, 8)}`;
  await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, ?, 0, '{}')").bind(id, kind).run();
  return id;
}

export interface FakeDoc {
  path: string;
  time: string;
  body: unknown;
  status?: number;
}

export const INDEX = "https://vendor.fake/csaf/changes.csv";

export function fakeFetch(docs: FakeDoc[], format: "csv" | "rss" | "json" = "csv"): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url === INDEX) {
      if (format === "rss") return new Response(`<?xml version="1.0"?><rss xmlns:csaf="urn:csaf"><channel>${docs.map((d) => `<item><title>${d.path}</title><pubDate>${new Date(d.time).toUTCString()}</pubDate><csaf:link>${new URL(d.path, INDEX).href}</csaf:link></item>`).join("")}</channel></rss>`);
      if (format === "json") return new Response(JSON.stringify(docs.map((d) => ({ ID: d.path, product: ["PAN-OS"], updated: d.time }))));
      return new Response(docs.map((d) => `"${d.path}","${d.time}"`).join("\n"));
    }
    const d = docs.find((x) => url === new URL(x.path, INDEX).href);
    if (!d) return new Response("not found", { status: 404 });
    if (d.status) return new Response("err", { status: d.status });
    return new Response(JSON.stringify(d.body));
  }) as typeof fetch;
  return { fetch: f, calls };
}

export function ctx(id: string, kind: string, f: typeof fetch, extra: Record<string, unknown> = {}): IngestContext {
  return { env, source: { id, kind, config: { index_url: INDEX, doc_url_base: INDEX, d1_retry_base_ms: 1, ...extra } }, now: () => new Date("2026-12-15T10:00:00Z"), fetch: f };
}

export async function rowsFor(cve: string): Promise<Advisory[]> {
  const { results } = await env.DB.prepare("SELECT a.doc_json FROM advisory_cves c JOIN advisories a ON a.id = c.advisory_id WHERE c.cve = ? ORDER BY a.component")
    .bind(cve)
    .all<{ doc_json: string }>();
  return results.map((r) => JSON.parse(r.doc_json) as Advisory);
}

export async function ledger(table: string, docId: string) {
  return env.DB.prepare(`SELECT state, attempts, next_check_at, last_error FROM ${table} WHERE doc_id = ?`).bind(docId).first<{ state: string; attempts: number; next_check_at: string | null; last_error: string | null }>();
}

let cveSeq = 928000;
export const freshCve = () => `CVE-2026-${++cveSeq}`;

type Leaf = { pid: string; version: string; range?: boolean };
export function csaf(opts: { id: string; vendor: string; product: string; cve?: string; affected: Leaf[]; fixed: Leaf[]; others?: { product: string; pid: string; version: string }[]; score?: number }): unknown {
  const leaf = (product: string, l: Leaf) => ({
    category: l.range ? "product_version_range" : "product_version",
    name: l.version,
    product: { product_id: l.pid, name: `${opts.vendor} ${product} ${l.version}` },
  });
  const branches = [{ category: "product_name", name: opts.product, branches: [...opts.affected, ...opts.fixed].map((l) => leaf(opts.product, l)) }];
  for (const o of opts.others ?? []) branches.push({ category: "product_name", name: o.product, branches: [leaf(o.product, { pid: o.pid, version: o.version })] });
  return {
    document: {
      csaf_version: "2.0",
      category: "csaf_security_advisory",
      title: `${opts.product} advisory ${opts.id}`,
      tracking: { id: opts.id, initial_release_date: "2026-12-01T00:00:00Z", current_release_date: "2026-12-02T00:00:00Z", status: "final", version: "1" },
      references: [{ category: "self", url: `https://vendor.fake/advisories/${opts.id}` }],
    },
    product_tree: { branches: [{ category: "vendor", name: opts.vendor, branches }] },
    vulnerabilities: [
      {
        ...(opts.cve ? { cve: opts.cve } : {}),
        title: `${opts.product} flaw`,
        product_status: { known_affected: [...opts.affected.map((l) => l.pid), ...(opts.others ?? []).map((o) => o.pid)], fixed: opts.fixed.map((l) => l.pid) },
        scores: [{ products: opts.affected.map((l) => l.pid), cvss_v3: { baseScore: opts.score ?? 9.8 } }],
      },
    ],
  };
}
