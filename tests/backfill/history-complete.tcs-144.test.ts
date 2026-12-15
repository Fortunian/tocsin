import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import curlRec from "../fixtures/cvelist/CVE-2023-38545.json";

// TCS-144 item 7: POST /v1/internal/import-product marks product_catalog
// history_complete = 1 on the final batch, only for a product that received
// at least 1 record and has a CNA alias, and only when the batch has 0 errors.

const TOKEN = "tok-fixture-history-144";
let seq = 1440000;

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function post(records: unknown[], final: boolean): Promise<{ errors: string[]; imported: number }> {
  seq += 1;
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://tocsin.test/v1/internal/import-product", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ records, last_id: `CVE-2018-${seq}`, skipped: 0, final }),
    }),
    { ...env, IMPORT_TOKEN: TOKEN } as typeof env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  return (await res.json()) as { errors: string[]; imported: number };
}

// A catalog product with a CNA alias "<vendor>|<product>" of its own.
async function seedProduct(): Promise<{ id: string; vendor: string; product: string }> {
  const tag = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const vendor = `vtcs144${tag}`;
  const product = `ptcs144${tag}`;
  const id = `${vendor}:${product}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', 1, '2026-12-15T00:00:00Z')").bind(id, product),
    env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?)").bind(`${vendor}|${product}`, id),
  ]);
  return { id, vendor, product };
}

// The real curl record, with a fresh CVE id and the seeded product's names.
function recordFor(p: { vendor: string; product: string }): unknown {
  seq += 1;
  const r = JSON.parse(JSON.stringify(curlRec).split("CVE-2023-38545").join(`CVE-2017-${seq}`)) as { containers: { cna: { affected: { vendor: string; product: string }[] } } };
  for (const a of r.containers.cna.affected) {
    a.vendor = p.vendor;
    a.product = p.product;
  }
  return r;
}

const flag = async (id: string) =>
  (await env.DB.prepare("SELECT history_complete, coverage_since FROM product_catalog WHERE id = ?").bind(id).first<{ history_complete: number; coverage_since: string | null }>())!;

describe("the import route sets history_complete", () => {
  it("a final import with records sets 1 for that product only", async () => {
    const hit = await seedProduct();
    const empty = await seedProduct();
    const a = await post([recordFor(hit)], true);
    expect(a.errors).toEqual([]);
    expect(a.imported).toBe(1);
    const f = await flag(hit.id);
    expect(f.history_complete).toBe(1);
    expect(f.coverage_since).toBe((curlRec as { cveMetadata: { datePublished: string } }).cveMetadata.datePublished);
    expect((await flag(empty.id)).history_complete).toBe(0);
  });

  it("a final import with 0 resolved records leaves 0", async () => {
    const p = await seedProduct();
    const a = await post([recordFor({ vendor: "nobody144", product: "nothing144" })], true);
    expect(a.errors).toEqual([]);
    expect((await flag(p.id)).history_complete).toBe(0);
  });

  it("a batch that is not final leaves 0", async () => {
    const p = await seedProduct();
    await post([recordFor(p)], false);
    expect((await flag(p.id)).history_complete).toBe(0);
  });

  it("a final batch with an error leaves 0", async () => {
    const p = await seedProduct();
    const bad = { cveMetadata: { state: "PUBLISHED" }, containers: {} };
    const a = await post([recordFor(p), bad], true);
    expect(a.errors.length).toBeGreaterThan(0);
    expect((await flag(p.id)).history_complete).toBe(0);
  });

  it("a batch with an error keeps the cursor, so a resume resends it before final", async () => {
    const p = await seedProduct();
    const cursor = async () => (await env.DB.prepare("SELECT last_id, done_at FROM backfill WHERE ecosystem = 'product'").first<{ last_id: string | null; done_at: string | null }>())?.last_id ?? null;
    await post([], false);
    const before = await cursor();
    const bad = { cveMetadata: { state: "PUBLISHED" }, containers: {} };
    const a = await post([recordFor(p), bad], false);
    expect(a.errors.length).toBeGreaterThan(0);
    expect(await cursor()).toBe(before);
    expect((await flag(p.id)).history_complete).toBe(0);
  });

  it("a product with records but no CNA alias stays 0", async () => {
    const p = await seedProduct();
    await post([recordFor(p)], false);
    await env.DB.prepare("DELETE FROM product_aliases WHERE product_id = ?").bind(p.id).run();
    await post([], true);
    expect((await flag(p.id)).history_complete).toBe(0);
  });
});
