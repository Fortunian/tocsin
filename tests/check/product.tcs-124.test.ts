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

describe("comparator dotted (TCS-124)", async () => {
  const { compareDotted, validDotted } = await import("../../src/check/match/dotted");
  const { matchAdvisory, comparatorByName } = await import("../../src/check/match");

  it("orders vendor versions numerically, with letter suffixes after the base", () => {
    expect(compareDotted("1.25.10", "1.25.9")).toBe(1);
    expect(compareDotted("1.0", "1.0.0")).toBe(0);
    expect(compareDotted("1.1.1w", "1.1.1")).toBe(1);
    expect(compareDotted("9.6p1", "9.6")).toBe(1);
    expect(compareDotted("9.6p1", "9.7")).toBe(-1);
    expect(validDotted("1.2.3")).toBe(true);
    expect(validDotted("v1.2")).toBe(false);
    expect(validDotted("")).toBe(false);
  });

  it("the catalog row names the comparator a product dependency uses", async () => {
    const row = await env.DB.prepare("SELECT comparator FROM product_catalog WHERE id = 'f5:nginx'").first<{ comparator: string }>();
    expect(comparatorByName(row!.comparator)).toBeDefined();
    const adv = {
      ecosystem: "product",
      component: "f5:nginx",
      affected: [{ introduced: "1.0.0", fixed: "1.27.1" }],
      fixed_versions: [],
    } as never;
    const dep = { ecosystem: "product", name: "f5:nginx", version: "1.25.3" };
    expect(matchAdvisory(dep, adv, { comparator: row!.comparator })).toEqual({ affected: true, fixed_in: "1.27.1" });
    expect(matchAdvisory({ ...dep, version: "1.27.1" }, adv, { comparator: row!.comparator })).toEqual({ affected: false });
    expect(matchAdvisory(dep, adv, { comparator: "nope" }).skipped).toBe("unsupported_ecosystem");
  });
});

describe("POST /v1/check with ecosystem product (TCS-124)", async () => {
  const { exports } = await import("cloudflare:workers");
  const { seed, idFor } = await import("../routes/seed.tcs-3");

  async function post(deps: object[]): Promise<{ affected: { advisory_id: string; fixed_in: string | null }[]; skipped: { reason: string }[]; coverage: { ecosystem: string; since: string | null; complete: boolean }[] }> {
    const res = await exports.default.fetch("https://tocsin.test/v1/check", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.124" },
      body: JSON.stringify({ dependencies: deps }),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  async function seedPostgres(n: number): Promise<string> {
    const id = idFor("P124", n);
    const [doc] = await seed([{ id, cursor: 9_000_000 + n, ecosystem: "product", component: "postgresql:postgresql" }]);
    doc.affected = [{ introduced: "16.0", fixed: "16.5" }] as never;
    doc.fixed_versions = [];
    await env.DB.prepare("UPDATE advisories SET doc_json = ? WHERE id = ?").bind(JSON.stringify(doc), id).run();
    return id;
  }

  it("resolves the alias postgres and returns the fixed version of an affected version", async () => {
    const id = await seedPostgres(1);
    const out = await post([{ ecosystem: "product", name: "Postgres", version: "16.2" }]);
    expect(out.affected).toEqual([expect.objectContaining({ advisory_id: id, fixed_in: "16.5" })]);
    expect(out.coverage).toEqual([{ ecosystem: "product", since: "2026-12-15T03:26:44.333Z", complete: true }]);
  });

  it("does not return the advisory for the fixed version", async () => {
    await seedPostgres(2);
    const out = await post([{ ecosystem: "product", name: "postgres", version: "16.5" }]);
    expect(out.affected).toEqual([]);
    expect(out.skipped).toEqual([]);
  });

  it("skips an unknown product with reason unknown_product", async () => {
    const out = await post([{ ecosystem: "product", name: "NoSuchProduct", version: "1.0" }]);
    expect(out.affected).toEqual([]);
    expect(out.skipped).toEqual([expect.objectContaining({ reason: "unknown_product" })]);
  });
});
