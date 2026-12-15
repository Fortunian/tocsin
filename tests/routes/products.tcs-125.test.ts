import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { PRODUCT_SEARCH_SQL } from "../../src/routes/products";

// TCS-125: GET /v1/products?q= through the production entry (src/index.ts).

const get = (q: string, headers: Record<string, string> = {}) =>
  exports.default.fetch(`https://tocsin.test/v1/products?q=${encodeURIComponent(q)}`, { headers: { "CF-Connecting-IP": "2001:db8:125::1", ...headers } });

interface Answer {
  products: Array<{ id: string; display_name: string; family: string }>;
}

describe("GET /v1/products", () => {
  it("prefix ng returns f5:nginx", async () => {
    const res = await get("ng");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Answer;
    expect(body.products.map((p) => p.id)).toContain("f5:nginx");
  });

  it("the prefix is case-insensitive and a disabled product is absent", async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, 'x', 'software', 'dotted', 0, '2026-12-15T00:00:00Z')").bind(`off${tag}:off`),
      env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?)").bind(`zzoff${tag}`, `off${tag}:off`),
      env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, 'y', 'software', 'dotted', 1, '2026-12-15T00:00:00Z')").bind(`on${tag}:on`),
      env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?)").bind(`zzon${tag}`, `on${tag}:on`),
    ]);
    const body = (await (await get(`ZZO`)).json()) as Answer;
    const ids = body.products.map((p) => p.id);
    expect(ids).toContain(`on${tag}:on`);
    expect(ids).not.toContain(`off${tag}:off`);
  });

  it("the page cap is the settings row products.search_page_cap", async () => {
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 8; i++) {
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, 'c', 'software', 'dotted', 1, '2026-12-15T00:00:00Z')").bind(`capv${i}:capp`));
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES (?, ?)").bind(`capq${i}`, `capv${i}:capp`));
    }
    stmts.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('products.search_page_cap', '3')"));
    await env.DB.batch(stmts);
    try {
      const body = (await (await get("capq")).json()) as Answer;
      expect(body.products).toHaveLength(3);
    } finally {
      await env.DB.prepare("UPDATE settings SET value = '100' WHERE key = 'products.search_page_cap'").run();
    }
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'products.search_page_cap'").first<{ value: string }>();
    expect(row?.value).toBe("100");
  });

  it("an ETag answers 304 on If-None-Match", async () => {
    const first = await get("postg");
    const tag = first.headers.get("ETag");
    expect(tag).toMatch(/^"[0-9a-f]{32}"$/);
    const again = await get("postg", { "If-None-Match": tag! });
    expect(again.status).toBe(304);
  });

  it("an empty q is a 400", async () => {
    expect((await get("")).status).toBe(400);
  });

  it("the search uses the alias primary key", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${PRODUCT_SEARCH_SQL}`).bind("ng", 100).all<{ detail: string }>();
    const p = results.map((r) => r.detail).join("\n");
    expect(p).toMatch(/SEARCH a USING (PRIMARY KEY|INDEX sqlite_autoindex_product_aliases_1) \(alias>\? AND alias<\?\)/);
    expect(p).not.toMatch(/SCAN a\b(?! USING)/);
  });
});
