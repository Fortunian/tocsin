// TCS-138: GET /v1/status carries `product_coverage`, one entry per enabled
// catalog product, complete only after that product's history is imported.
// Each source row also carries the last good index read (last_index_at,
// last_index_entries). The product read is one bounded read of product_catalog.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { markProductHistoryComplete } from "../../src/check/product";
import { PRODUCT_HISTORY_SQL } from "../../src/site/data";
import { get } from "./seed.tcs-3";

interface ProductCoverage {
  product: string;
  since: string | null;
  complete: boolean;
}
interface StatusAnswer {
  sources: Record<string, unknown>[];
  product_coverage: ProductCoverage[];
}

let n = 0;
// A catalog product of its own; ids unique to this file and case.
async function seedProduct(enabled: 0 | 1): Promise<string> {
  n += 1;
  const id = `zz138vend${n}${Date.now().toString(36)}:prod`;
  await env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', ?, '2026-12-15T00:00:00Z')")
    .bind(id, id, enabled)
    .run();
  return id;
}

async function status(ip: string): Promise<StatusAnswer> {
  const res = await get("/v1/status", ip);
  expect(res.status).toBe(200);
  return (await res.json()) as StatusAnswer;
}

async function cvelistSince(): Promise<string> {
  const row = await env.DB.prepare("SELECT coverage_since FROM sources WHERE id = 'cvelist'").first<{ coverage_since: string | null }>();
  if (!row?.coverage_since) throw new Error("fixture: cvelist has no coverage_since");
  return row.coverage_since;
}

describe("/v1/status product_coverage (TCS-138)", () => {
  it("lists every enabled product sorted by id; an unmarked product is partial, a marked one complete", async () => {
    const open = await seedProduct(1);
    const done = await seedProduct(1);
    await markProductHistoryComplete(env.DB, done, "1999-01-01T00:00:00Z");
    const delta = await cvelistSince();

    const body = await status("192.0.2.144");
    const ids = body.product_coverage.map((p) => p.product);
    expect(ids).toEqual([...ids].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0)));
    const enabled = await env.DB.prepare("SELECT COUNT(*) AS n FROM product_catalog WHERE enabled = 1").first<{ n: number }>();
    expect(body.product_coverage).toHaveLength(enabled?.n ?? -1);

    const by = new Map(body.product_coverage.map((p) => [p.product, p]));
    expect(by.get(open)).toEqual({ product: open, since: delta, complete: false });
    expect(by.get(done)).toEqual({ product: done, since: "1999-01-01T00:00:00Z", complete: true });
    // A seeded catalog product (migration 0039) starts with no history.
    expect(by.get("f5:nginx")?.complete).toBe(false);
  });

  it("a disabled product is not listed", async () => {
    const off = await seedProduct(0);
    const body = await status("192.0.2.145");
    expect(body.product_coverage.map((p) => p.product)).not.toContain(off);
  });

  it("the namespace-wide backfill row `product` does not make a product complete", async () => {
    const open = await seedProduct(1);
    await env.DB.prepare("INSERT OR REPLACE INTO backfill (ecosystem, started_at, done_at, coverage_since) VALUES ('product', '2026-12-15T00:00:00Z', '2026-12-15T01:00:00Z', '1999-01-01T00:00:00Z')").run();
    const body = await status("192.0.2.146");
    expect(body.product_coverage.find((p) => p.product === open)?.complete).toBe(false);
    await env.DB.prepare("DELETE FROM backfill WHERE ecosystem = 'product'").run();
  });

  it("each vendor source carries last_index_at and last_index_entries", async () => {
    await env.DB.prepare("UPDATE sources SET last_index_at = '2026-12-15T15:00:00.000Z', last_index_entries = 42 WHERE id = 'vendor-fortinet'").run();
    const body = await status("192.0.2.147");
    const vendors = body.sources.filter((s) => String(s.id).startsWith("vendor-"));
    expect(vendors.length).toBeGreaterThan(0);
    for (const s of vendors) {
      expect(s).toHaveProperty("last_index_at");
      expect(s).toHaveProperty("last_index_entries");
    }
    expect(vendors.find((s) => s.id === "vendor-fortinet")).toMatchObject({ last_index_at: "2026-12-15T15:00:00.000Z", last_index_entries: 42 });
  });

  it("EXPLAIN QUERY PLAN of the product read touches only product_catalog, with no temp B-tree", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${PRODUCT_HISTORY_SQL}`).all<{ detail: string }>();
    const detail = results.map((r) => r.detail);
    expect(detail.length).toBeGreaterThan(0);
    for (const d of detail) expect(d).toMatch(/product_catalog/);
    expect(detail.join("\n")).not.toMatch(/TEMP B-TREE FOR (JOIN|GROUP)/);
  });
});
