import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { PRODUCT_CANDIDATE_SQL, PRODUCT_RESOLVE_SQL } from "../../src/check/candidates";
import { productAliasKey } from "../../src/ingest/product-catalog";

// TCS-124 (T13): EXPLAIN QUERY PLAN of the two product-check statements of
// POST /v1/check, over 130,000 non-product advisories plus 50,000 product
// advisories on the 20 seeded catalog products. Each plan is read twice: on
// the fresh tables (no sqlite_stat1) and again after ANALYZE.
//
// Rows go in as multi-row batches of 500: one INSERT ... SELECT per batch with
// the 500 rows in one JSON parameter (D1 allows at most 100 bound parameters).

const NON_PRODUCT = 130_000;
const PRODUCT = 50_000;
const BATCH = 500;
const ECOSYSTEMS = ["npm", "PyPI", "Go", "Packagist", "crates.io", "Maven", "node", "php"];

const INSERT_BATCH =
  "INSERT INTO advisories (id, cve_primary, ecosystem, component, severity_label, exploited, published_at, modified_at, doc_json, cursor) " +
  "SELECT json_extract(value, '$[0]'), NULL, json_extract(value, '$[1]'), json_extract(value, '$[2]'), 'high', 0, " +
  "'2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', json_object('id', json_extract(value, '$[0]')), json_extract(value, '$[3]') " +
  "FROM json_each(?)";

let productIds: string[] = [];

async function plan(sql: string, params: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

async function seedVolume(): Promise<void> {
  const total = NON_PRODUCT + PRODUCT;
  // Cursors start far above any other seed in this file, so the UNIQUE cursor never collides.
  const base = 9_000_000;
  for (let start = 0; start < total; start += BATCH * 20) {
    const stmts = [];
    for (let b = start; b < Math.min(total, start + BATCH * 20); b += BATCH) {
      const rows: [string, string, string, number][] = [];
      for (let i = b; i < Math.min(total, b + BATCH); i++) {
        const id = "tcs_C124P" + String(i).padStart(21, "0");
        if (i < NON_PRODUCT) rows.push([id, ECOSYSTEMS[i % ECOSYSTEMS.length], `pkg-fixture-${i % 5000}`, base + i]);
        else rows.push([id, "product", productIds[i % productIds.length], base + i]);
      }
      stmts.push(env.DB.prepare(INSERT_BATCH).bind(JSON.stringify(rows)));
    }
    await env.DB.batch(stmts);
  }
}

// One full request worth of alias keys: catalog ids, typed names, a CNA pair and an unknown name.
function aliasKeys(): string {
  return JSON.stringify(
    [...productIds, "nginx", "Postgres ", "f5|nginx open source", "no-such-product"].map(productAliasKey),
  );
}

function expectResolvePlan(p: string): void {
  expect(p).toContain("SEARCH a USING INDEX sqlite_autoindex_product_aliases_1 (alias=?)");
  expect(p).toContain("SEARCH c USING INDEX sqlite_autoindex_product_catalog_1 (id=?)");
  expect(p).not.toMatch(/SCAN a(?! USING)\b/);
  expect(p).not.toMatch(/SCAN advisories(?! USING)/);
}

function expectCandidatePlan(p: string): void {
  expect(p).toContain("USING INDEX idx_advisories_component_ecosystem");
  expect(p).not.toMatch(/SCAN advisories(?! USING)/);
  expect(p).not.toMatch(/SCAN a(?! USING)\b/);
}

beforeAll(async () => {
  const { results } = await env.DB.prepare("SELECT id FROM product_catalog WHERE enabled = 1 ORDER BY id").all<{ id: string }>();
  productIds = results.map((r) => r.id);
  await seedVolume();
}, 600_000);

describe("product check query plans on 130,000 + 50,000 advisories", () => {
  it("seeds the full volume: 130,000 non-product rows and 50,000 product rows over the 20 catalog products", async () => {
    expect(productIds).toHaveLength(20);
    const row = await env.DB.prepare(
      "SELECT SUM(ecosystem = 'product') AS product, SUM(ecosystem <> 'product') AS other, " +
        "COUNT(DISTINCT CASE WHEN ecosystem = 'product' THEN component END) AS components " +
        "FROM advisories WHERE id LIKE 'tcs_C124P%'",
    ).first<{ product: number; other: number; components: number }>();
    expect(row).toEqual({ product: PRODUCT, other: NON_PRODUCT, components: 20 });
  });

  it("without ANALYZE: the alias read seeks both primary keys, the candidate read seeks idx_advisories_component_ecosystem", async () => {
    expectResolvePlan(await plan(PRODUCT_RESOLVE_SQL, [aliasKeys()]));
    expectCandidatePlan(await plan(PRODUCT_CANDIDATE_SQL, [aliasKeys()]));
  });

  it("after ANALYZE: the same indexes, still no table scan", async () => {
    await env.DB.prepare("ANALYZE").run();
    expectResolvePlan(await plan(PRODUCT_RESOLVE_SQL, [aliasKeys()]));
    expectCandidatePlan(await plan(PRODUCT_CANDIDATE_SQL, [aliasKeys()]));
  });

  it("the candidate read returns exactly the product rows of the resolved aliases", async () => {
    const keys = JSON.stringify(["nginx", "Postgres "].map(productAliasKey));
    const { results } = await env.DB.prepare(PRODUCT_CANDIDATE_SQL).bind(keys).all<{ doc_json: string }>();
    // 50,000 product rows over 20 products in round robin: 2,500 rows each.
    expect(results).toHaveLength(5000);
    const { results: resolved } = await env.DB.prepare(PRODUCT_RESOLVE_SQL).bind(keys).all<{ product_id: string }>();
    expect(resolved.map((r) => r.product_id).sort()).toEqual(["f5:nginx", "postgresql:postgresql"]);
  });
});
