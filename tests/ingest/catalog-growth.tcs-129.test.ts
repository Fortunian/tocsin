import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { comparatorByName } from "../../src/check/match";

// TCS-129: catalog growth (migration 0044). Rows seeded by migrations only;
// other suites add rows with ids "vend<tag>:prod<tag>", left out here.
const SEEDED = "c.added_at = '2026-12-15T00:00:00Z' AND c.id NOT LIKE 'vend%:prod%'";

describe("product catalog growth (migration 0044)", () => {
  it("seeds at least 140 enabled products", async () => {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM product_catalog c WHERE c.enabled = 1 AND ${SEEDED}`).first<{ n: number }>();
    expect(r?.n).toBeGreaterThanOrEqual(140);
  });

  it("every seeded row names a known comparator, a CPE vendor:product id and its own id alias", async () => {
    const { results } = await env.DB.prepare(`SELECT c.id, c.comparator, a.product_id AS self FROM product_catalog c LEFT JOIN product_aliases a ON a.alias = c.id WHERE ${SEEDED}`).all<{ id: string; comparator: string; self: string | null }>();
    for (const r of results) {
      expect(comparatorByName(r.comparator), r.id).toBeDefined();
      expect(r.id).toMatch(/^[a-z0-9_.-]+:[a-z0-9_.+-]+$/);
      expect(r.self, r.id).toBe(r.id);
    }
  });

  it("resolves typed names of new products", async () => {
    for (const [alias, id] of [["traefik", "traefik:traefik"], ["tomcat", "apache:tomcat"], ["keycloak", "redhat:keycloak"], ["nginx", "f5:nginx"]]) {
      const r = await env.DB.prepare("SELECT product_id FROM product_aliases WHERE alias = ?").bind(alias).first<{ product_id: string }>();
      expect(r?.product_id, alias).toBe(id);
    }
  });
});
