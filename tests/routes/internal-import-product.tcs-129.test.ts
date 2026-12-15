import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Advisory } from "../../src/schema/advisory";
import twoProducts from "../fixtures/cvelist/derived-CVE-2024-7347-plus-openssl.json";
import outside from "../fixtures/cvelist/CVE-2026-152084.json";

// POST/GET /v1/internal/import-product through the production worker (src/index.ts).
const TOKEN = "tok-fixture-import-129";
const URL_BASE = "https://tocsin.test/v1/internal/import-product";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function call(init: RequestInit & { token?: string | null } = {}, path = ""): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.token !== null) headers.set("Authorization", `Bearer ${init.token ?? TOKEN}`);
  if (init.body !== undefined) headers.set("Content-Type", "application/json");
  const e = { ...env, IMPORT_TOKEN: TOKEN } as typeof env;
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${URL_BASE}${path}`, { method: init.method, headers, body: init.body }), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

let cveSeq = 941000;
function rec(src: unknown): { id: string; body: unknown } {
  cveSeq += 1;
  const id = `CVE-2026-${cveSeq}`;
  const orig = (src as { cveMetadata: { cveId: string } }).cveMetadata.cveId;
  return { id, body: JSON.parse(JSON.stringify(src).split(orig).join(id)) };
}

async function rowsFor(cve: string): Promise<Advisory[]> {
  const { results } = await env.DB.prepare("SELECT a.doc_json FROM advisory_cves c JOIN advisories a ON a.id = c.advisory_id WHERE c.cve = ? ORDER BY a.component").bind(cve).all<{ doc_json: string }>();
  return results.map((r) => JSON.parse(r.doc_json) as Advisory);
}

interface Answer {
  imported: number;
  unchanged: number;
  skipped: number;
  errors: string[];
  last_id: string;
  done_at: string | null;
}

describe("POST /v1/internal/import-product", () => {
  it("401 without a token, 403 with a wrong one", async () => {
    expect((await call({ method: "POST", body: "{}", token: null })).status).toBe(401);
    expect((await call({ method: "POST", body: "{}", token: "wrong" })).status).toBe(403);
    expect((await call({ method: "GET", token: null })).status).toBe(401);
  });

  it("imports catalog products through the cvelist normalizer; a second post imports 0", async () => {
    await env.DB.prepare("DELETE FROM backfill WHERE ecosystem = 'product'").run();
    const a = rec(twoProducts);
    const out = rec(outside);
    const body = JSON.stringify({ records: [a.body, out.body], skipped: 0, last_id: a.id, start: true });
    const res = await call({ method: "POST", body });
    expect(res.status).toBe(200);
    const first = (await res.json()) as Answer;
    expect(first.errors).toEqual([]);
    expect(first.imported).toBe(1);
    expect(first.skipped).toBe(1);
    const docs = await rowsFor(a.id);
    expect(docs.map((d) => d.component)).toEqual(["f5:nginx", "openssl:openssl"]);
    expect(docs[0].sources[0]).toMatchObject({ source: "cvelist", source_id: `${a.id}|f5:nginx` });
    expect(await rowsFor(out.id)).toEqual([]);

    const again = (await (await call({ method: "POST", body: JSON.stringify({ records: [a.body], skipped: 0, last_id: a.id }) })).json()) as Answer;
    expect(again.imported).toBe(0);
    expect(again.unchanged).toBe(1);

    const row = await env.DB.prepare("SELECT imported, last_id FROM backfill WHERE ecosystem = 'product'").first<{ imported: number; last_id: string }>();
    expect(row).toEqual({ imported: 1, last_id: a.id });
    const status = (await (await call({ method: "GET" })).json()) as { ecosystem: string; last_id: string; max_batch: number };
    expect(status.ecosystem).toBe("product");
    expect(status.last_id).toBe(a.id);
    expect(status.max_batch).toBeGreaterThan(0);
  });

  it("refuses a batch over import.max_batch and writes nothing", async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('import.max_batch', '1')").run();
    try {
      const a = rec(twoProducts);
      const b = rec(twoProducts);
      const res = await call({ method: "POST", body: JSON.stringify({ records: [a.body, b.body], skipped: 0, last_id: b.id }) });
      expect(res.status).toBe(413);
      expect(await rowsFor(a.id)).toEqual([]);
    } finally {
      await env.DB.prepare("UPDATE settings SET value='100' WHERE key='import.max_batch'").run();
    }
  });

  it("a body that is not the import shape is a 400", async () => {
    expect((await call({ method: "POST", body: JSON.stringify({ records: "x" }) })).status).toBe(400);
  });
});
