import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { Ingester, IngestContext, RunResult } from "../../src/ingest/types";
import type { Advisory } from "../../src/schema/advisory";

// TCS-128: drives one vendor CSAF ingester through a local fake fetch (0 network calls).
// Each call gets a fresh CVE id and document path, so tests own their rows.
let seq = 0;

export interface Feed {
  index: string;
  docs: Map<string, unknown>;
  calls: string[];
}

export function feedFor(fixture: unknown, opts: { status?: number } = {}): { feed: Feed; cve: string; path: string } {
  seq += 1;
  const orig = (fixture as { vulnerabilities: { cve: string }[] }).vulnerabilities[0].cve;
  const cve = `CVE-2099-${128000 + seq}`;
  const path = `2099/doc-${seq}-${Math.random().toString(36).slice(2, 8)}.json`;
  const body = JSON.parse(JSON.stringify(fixture).split(orig).join(cve));
  const feed: Feed = { index: `"${path}","2099-01-${String((seq % 28) + 1).padStart(2, "0")}T00:00:${String(seq % 60).padStart(2, "0")}Z"\n`, docs: new Map([[path, opts.status ?? body]]), calls: [] };
  return { feed, cve, path };
}

export function fakeFetch(feed: Feed): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    feed.calls.push(url);
    if (url.endsWith("changes.csv")) return new Response(feed.index);
    const key = url.replace("https://vendor.fake/csaf/", "");
    const body = feed.docs.get(key);
    if (body === undefined) return new Response("nf", { status: 404 });
    if (typeof body === "number") return new Response("err", { status: body });
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
}

export async function run(ing: Ingester, feed: Feed, now = new Date("2099-06-01T00:00:00Z"), extra: Record<string, unknown> = {}): Promise<RunResult> {
  const ctx: IngestContext = {
    env,
    now: () => now,
    fetch: fakeFetch(feed),
    source: { id: ing.id, kind: ing.id, config: { index_url: "https://vendor.fake/csaf/changes.csv", doc_url_base: "https://vendor.fake/csaf/", cursor: "", d1_retry_attempts: 1, d1_retry_base_ms: 1, ...extra } },
  };
  return ing.run(ctx);
}

export async function advisoriesFor(cve: string): Promise<Advisory[]> {
  const { results } = await env.DB.prepare("SELECT doc_json FROM advisories WHERE cve_primary = ? ORDER BY component").bind(cve).all<{ doc_json: string }>();
  return results.map((r) => JSON.parse(r.doc_json) as Advisory);
}

export async function ledgerRow(table: string, path: string) {
  return env.DB.prepare(`SELECT state, attempts, next_check_at, last_error FROM ${table} WHERE doc_id = ?`).bind(path).first<{ state: string; attempts: number; next_check_at: string | null; last_error: string | null }>();
}

// A D1 spy: counts write statements (batch + run) on env.DB during fn.
export async function countWrites(fn: () => Promise<unknown>): Promise<number> {
  const db = env.DB as unknown as { batch: (...a: unknown[]) => Promise<unknown>; prepare: (sql: string) => unknown };
  const origBatch = db.batch.bind(db);
  const origPrepare = db.prepare.bind(db);
  let writes = 0;
  db.batch = async (stmts: unknown) => {
    writes += (stmts as unknown[]).length;
    return origBatch(stmts);
  };
  db.prepare = (sql: string) => {
    const st = origPrepare(sql) as { bind: (...a: unknown[]) => { run: () => Promise<unknown> } };
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) && !/^\s*UPDATE vendor_\w+_docs/i.test(sql)) {
      const bind = st.bind.bind(st);
      st.bind = (...a: unknown[]) => {
        const b = bind(...a);
        const r = b.run.bind(b);
        b.run = () => {
          writes += 1;
          return r();
        };
        return b;
      };
    }
    return st;
  };
  try {
    await fn();
  } finally {
    db.batch = origBatch;
    db.prepare = origPrepare;
  }
  return writes;
}

export function expectNoNetwork(feed: Feed): void {
  for (const c of feed.calls) expect(c.startsWith("https://vendor.fake/")).toBe(true);
}
