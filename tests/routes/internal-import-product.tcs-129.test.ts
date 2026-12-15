import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import nginxRec from "../fixtures/cvelist/CVE-2024-7347.json";
import outsideRec from "../fixtures/cvelist/CVE-2026-152084.json";

// TCS-129: POST/GET /v1/internal/import-product through the production worker.
const TOKEN = "tok-fixture-import-129";
const BASE = "https://tocsin.test/v1/internal/import-product";
let cveSeq = 1290000;

// A real CVE 5 record with a fresh CVE id, so each test owns its rows.
export function freshRecord(src: unknown, published?: string): { id: string; body: Record<string, unknown> } {
  cveSeq += 1;
  const id = `CVE-2019-${cveSeq}`;
  const orig = (src as { cveMetadata: { cveId: string } }).cveMetadata.cveId;
  const body = JSON.parse(JSON.stringify(src).split(orig).join(id)) as { cveMetadata: Record<string, string> };
  if (published) {
    body.cveMetadata.datePublished = published;
    body.cveMetadata.dateUpdated = published;
  }
  return { id, body };
}

async function call(method: string, body?: unknown, token: string | null = TOKEN): Promise<Response> {
  const headers = new Headers();
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const e = { ...env, IMPORT_TOKEN: TOKEN } as typeof env;
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(BASE, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

interface Answer {
  imported: number;
  unchanged: number;
  skipped: number;
  errors: string[];
  last_id: string;
}

describe("POST /v1/internal/import-product (TCS-129)", () => {
  it("401 without a bearer, 403 with a wrong one", async () => {
    expect((await call("POST", { records: [], last_id: "x", skipped: 0 }, null)).status).toBe(401);
    expect((await call("POST", { records: [], last_id: "x", skipped: 0 }, "wrong")).status).toBe(403);
  });

  it("imports a catalog record once: a second post of the same batch imports 0", async () => {
    const r = freshRecord(nginxRec);
    const first = (await (await call("POST", { records: [r.body], last_id: r.id, skipped: 0 })).json()) as Answer;
    expect(first.errors).toEqual([]);
    expect(first.imported).toBe(1);
    const second = (await (await call("POST", { records: [r.body], last_id: r.id, skipped: 0 })).json()) as Answer;
    expect(second.imported).toBe(0);
    expect(second.unchanged).toBe(1);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM advisory_sources WHERE source = 'cvelist' AND source_id = ?").bind(`${r.id}|f5:nginx`).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("skips a record outside the catalog and writes nothing for it", async () => {
    const r = freshRecord(outsideRec);
    const a = (await (await call("POST", { records: [r.body], last_id: r.id, skipped: 0 })).json()) as Answer;
    expect(a.imported).toBe(0);
    expect(a.skipped).toBe(1);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM advisory_cves WHERE cve = ?").bind(r.id).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("GET answers the product backfill row and the batch cap", async () => {
    const res = await call("GET");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ecosystem: string; max_batch: number };
    expect(body.ecosystem).toBe("product");
    expect(body.max_batch).toBeGreaterThan(0);
  });
});
