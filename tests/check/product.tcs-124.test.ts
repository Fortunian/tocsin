import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// TCS-124: the product catalog seeded by migration 0039. Later steps add the
// dotted comparator and the POST /v1/check product cases to this file.

const RESOLVE_SQL = `SELECT a.alias, c.id, c.comparator
  FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id
  WHERE a.alias IN (SELECT value FROM json_each(?)) AND c.enabled = 1`;

async function resolve(names: string[]): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare(RESOLVE_SQL)
    .bind(JSON.stringify(names.map((n) => n.trim().toLowerCase())))
    .all<{ alias: string; id: string }>();
  return Object.fromEntries(results.map((r) => [r.alias, r.id]));
}

describe("product catalog seed (migration 0039)", () => {
  it("seeds 20 enabled products, each with the dotted comparator and its own id as an alias", async () => {
    const { results } = await env.DB.prepare(
      "SELECT c.id, c.comparator, c.enabled, (SELECT COUNT(*) FROM product_aliases a WHERE a.alias = c.id AND a.product_id = c.id) AS self FROM product_catalog c ORDER BY c.id",
    ).all<{ id: string; comparator: string; enabled: number; self: number }>();
    expect(results).toHaveLength(20);
    for (const r of results) {
      expect(r.id).toMatch(/^[a-z0-9_]+:[a-z0-9_]+$/);
      expect(r.comparator).toBe("dotted");
      expect(r.enabled).toBe(1);
      expect(r.self).toBe(1);
    }
  });

  it("resolves the user alias postgres and the real CNA pair of CVE-2024-7347", async () => {
    const got = await resolve(["postgres", "nginx", "f5|nginx open source", "NoSuchProduct"]);
    expect(got).toEqual({
      postgres: "postgresql:postgresql",
      nginx: "f5:nginx",
      "f5|nginx open source": "f5:nginx",
    });
  });

  it("does not resolve the real CNA pair F5 / NGINX Plus, which is outside the catalog", async () => {
    expect(await resolve(["f5|nginx plus"])).toEqual({});
  });

  it("does not resolve an alias of a disabled product", async () => {
    await env.DB.prepare("UPDATE product_catalog SET enabled = 0 WHERE id = 'redis:redis'").run();
    expect(await resolve(["redis"])).toEqual({});
  });

  it("seeds the cvelist source with its delta cursor, write cap and coverage_since", async () => {
    const row = await env.DB.prepare("SELECT kind, enabled, config_json, coverage_since FROM sources WHERE id = 'cvelist'").first<{
      kind: string;
      enabled: number;
      config_json: string;
      coverage_since: string | null;
    }>();
    expect(row?.kind).toBe("cvelist");
    expect(row?.enabled).toBe(1);
    const cfg = JSON.parse(row!.config_json) as Record<string, unknown>;
    expect(typeof cfg.cursor).toBe("string");
    expect(cfg.max_writes_per_tick).toBe(200);
    expect(row?.coverage_since).toBe(cfg.cursor);
  });
});
