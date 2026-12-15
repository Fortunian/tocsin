// Shared helpers for the TCS-128 vendor ingester tests. Every feed read goes
// through a local fake: 0 network calls. Each test owns its doc ids and CVE ids.
import { env } from "cloudflare:workers";
import type { IngestContext, Ingester } from "../../src/ingest/types";
import type { Advisory } from "../../src/schema/advisory";

let seq = 0;
let cveSeq = 128000;

export function nextCve(): string {
  cveSeq += 1;
  return `CVE-2026-${cveSeq}`;
}

// A real document with each of its CVE ids swapped for a fresh one.
export function withFreshCves(doc: unknown, cves: string[]): { body: unknown; map: Record<string, string> } {
  let text = JSON.stringify(doc);
  const map: Record<string, string> = {};
  for (const c of cves) {
    const fresh = nextCve();
    map[c] = fresh;
    text = text.split(c).join(fresh);
  }
  return { body: JSON.parse(text), map };
}

export interface Fake {
  fetch: typeof fetch;
  calls: string[];
}

export function fakeFetch(routes: Record<string, string>): Fake {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const body = routes[url];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(body);
  }) as typeof fetch;
  return { fetch: f, calls };
}

export async function newSource(kind: string, config: Record<string, unknown>): Promise<string> {
  seq += 1;
  const id = `${kind}-test-${seq}`;
  await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, ?, 0, ?)").bind(id, kind, JSON.stringify(config)).run();
  return id;
}

export function ctx(id: string, kind: string, config: Record<string, unknown>, f: typeof fetch, now = "2026-12-15T12:00:00Z"): IngestContext {
  return { env, source: { id, kind, config: { d1_retry_base_ms: 1, ...config } }, now: () => new Date(now), fetch: f };
}

export async function rowsFor(cve: string): Promise<Advisory[]> {
  const { results } = await env.DB.prepare("SELECT a.doc_json FROM advisory_cves c JOIN advisories a ON a.id = c.advisory_id WHERE c.cve = ? ORDER BY a.component")
    .bind(cve)
    .all<{ doc_json: string }>();
  return results.map((r) => JSON.parse(r.doc_json) as Advisory);
}

// The highest advisories.cursor: every insert and update moves it.
export async function advisoryCursor(): Promise<number> {
  const row = await env.DB.prepare("SELECT COALESCE(MAX(cursor), 0) AS c FROM advisories").first<{ c: number }>();
  return row?.c ?? 0;
}

export async function ledgerRow(table: string, docId: string): Promise<{ state: string; attempts: number; next_check_at: string | null } | null> {
  return env.DB.prepare(`SELECT state, attempts, next_check_at FROM ${table} WHERE doc_id = ?`).bind(docId).first();
}

export async function run(ingester: Ingester, c: IngestContext) {
  return ingester.run(c);
}
