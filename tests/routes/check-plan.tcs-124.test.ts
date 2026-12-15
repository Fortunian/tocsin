import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CANDIDATE_SQL } from "../../src/check/candidates";
import { PRODUCT_RESOLVE_SQL } from "../../src/check/run";
import { idFor, seed, type SeedRow } from "./seed.tcs-3";

// TCS-124: EXPLAIN QUERY PLAN of the product alias read and the candidate read
// at 130,000 advisories of which 50,000 are product rows.

async function plan(sql: string, params: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

beforeAll(async () => {
  const rows: SeedRow[] = Array.from({ length: 130_000 }, (_, i) => ({
    id: idFor("C124P", i),
    cursor: 1 + i,
    ecosystem: i < 50_000 ? "product" : "npm",
    component: i < 50_000 ? `vendor${i % 700}:product${i % 900}` : `pkg-${i % 5000}`,
  }));
  await seed(rows);
}, 600_000);

describe("product check plans at 130K advisories", () => {
  it("the alias read uses primary keys, never a table scan", async () => {
    const p = await plan(PRODUCT_RESOLVE_SQL, [JSON.stringify(["postgres", "nginx"])]);
    expect(p).not.toMatch(/SCAN (a|c|product_aliases|product_catalog)\b(?! USING)/);
    expect(p).toMatch(/SEARCH (a|product_aliases) USING (PRIMARY KEY|INDEX|COVERING INDEX)/);
    expect(p).toMatch(/SEARCH (c|product_catalog) USING (PRIMARY KEY|INDEX|COVERING INDEX)/);
  });

  it("the product candidate read uses idx_advisories_component_ecosystem", async () => {
    const p = await plan(CANDIDATE_SQL, [JSON.stringify([["product", "f5:nginx"]])]);
    expect(p).toContain("USING INDEX idx_advisories_component_ecosystem");
    expect(p).not.toMatch(/SCAN advisories(?! USING)/);
  });
});
