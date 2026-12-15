import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CANDIDATE_SQL } from "../../src/check/candidates";
import { PRODUCT_ALIAS_SQL } from "../../src/check/product";
import { idFor, seed, type SeedRow } from "./seed.tcs-3";

// TCS-124: EXPLAIN QUERY PLAN of the product alias read and the candidate
// query, over 130,000 advisories and 50,000 product catalog rows.

async function plan(sql: string, params: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

beforeAll(async () => {
  const rows: SeedRow[] = Array.from({ length: 130_000 }, (_, i) => ({
    id: idFor("P124Q", i),
    cursor: 2_000_000 + i,
    ecosystem: i % 3 === 0 ? "product" : "npm",
    component: i % 3 === 0 ? `vendor${i % 5000}:prod${i % 7}` : `pkg-${i % 4000}`,
  }));
  await seed(rows);
  const cat = env.DB.prepare("INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', 1, '2026-12-15T00:00:00Z')");
  const ali = env.DB.prepare("INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES (?, ?)");
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < 50_000; i++) {
    const id = `pv${i}:pp${i}`;
    stmts.push(cat.bind(id, `pp${i}`), ali.bind(id, id));
  }
  for (let i = 0; i < stmts.length; i += 1000) await env.DB.batch(stmts.slice(i, i + 1000));
}, 600_000);

describe("product check query plans at 130K advisories and 50K products", () => {
  it("the alias read uses the alias and catalog primary keys, no table scan", async () => {
    const p = await plan(PRODUCT_ALIAS_SQL, [JSON.stringify(["postgres", "pv7:pp7"])]);
    expect(p).toMatch(/SEARCH a USING (PRIMARY KEY|INDEX sqlite_autoindex_product_aliases)/);
    expect(p).toMatch(/SEARCH c USING (PRIMARY KEY|INDEX sqlite_autoindex_product_catalog)/);
    expect(p).not.toMatch(/SCAN (a|c)\b(?! USING)/);
  });

  it("the product candidate key uses idx_advisories_component_ecosystem", async () => {
    const p = await plan(CANDIDATE_SQL, [JSON.stringify([["product", "postgresql:postgresql"]])]);
    expect(p).toContain("USING INDEX idx_advisories_component_ecosystem");
    expect(p).not.toMatch(/SCAN advisories(?! USING)/);
  });
});
