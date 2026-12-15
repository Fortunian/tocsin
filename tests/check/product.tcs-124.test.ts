import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// TCS-124: the product catalog seeded by migrations/0039_product_catalog.sql.

describe("product catalog (migration 0039)", () => {
  it("seeds 20 enabled products, each with the dotted comparator and its own id alias", async () => {
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.comparator, c.enabled, a.product_id AS self
       FROM product_catalog c LEFT JOIN product_aliases a ON a.alias = c.id
       WHERE c.family IS NOT 'appliance' AND c.id IN (SELECT product_id FROM product_aliases WHERE alias IN ('nginx','postgres','mysql','mariadb','redis','mongodb','openssl','openssh','httpd','haproxy','kubernetes','docker','containerd','elasticsearch','rabbitmq','kafka','grafana','gitlab','jenkins','vault'))`,
    ).all<{ id: string; comparator: string; enabled: number; self: string | null }>();
    expect(results).toHaveLength(20);
    for (const r of results) {
      expect(r.comparator).toBe("dotted");
      expect(r.enabled).toBe(1);
      expect(r.self).toBe(r.id);
    }
  });

  it("resolves the alias postgres to postgresql:postgresql through the alias primary key", async () => {
    const row = await env.DB.prepare(
      `SELECT c.id FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id WHERE a.alias = ?`,
    )
      .bind("postgres")
      .first<{ id: string }>();
    expect(row?.id).toBe("postgresql:postgresql");
  });

  it("maps every alias to a catalog row (no orphan alias)", async () => {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM product_aliases a LEFT JOIN product_catalog c ON c.id = a.product_id WHERE c.id IS NULL`,
    ).first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("seeds the cvelist source with a cursor, a write cap and coverage_since", async () => {
    const row = await env.DB.prepare("SELECT kind, enabled, config_json, coverage_since FROM sources WHERE id = 'cvelist'")
      .first<{ kind: string; enabled: number; config_json: string; coverage_since: string | null }>();
    expect(row?.kind).toBe("cvelist");
    const cfg = JSON.parse(row?.config_json ?? "{}");
    expect(typeof cfg.cursor).toBe("string");
    expect(cfg.max_writes_per_tick).toBeGreaterThan(0);
    expect(row?.coverage_since).toBeTruthy();
  });
});

describe("dotted comparator (TCS-124 T5)", async () => {
  const { compareDotted, dottedComparator } = await import("../../src/check/match/dotted");
  const { matchAdvisory, comparatorByName } = await import("../../src/check/match/index");

  it("orders numeric parts as numbers, pads missing parts, and puts a suffix after the bare release", () => {
    expect(compareDotted("1.10.0", "1.9.9")).toBe(1);
    expect(compareDotted("1.2", "1.2.0")).toBe(0);
    expect(compareDotted("v1.25.3", "1.25.3")).toBe(0);
    expect(compareDotted("1.1.1", "1.1.1w")).toBe(-1);
    expect(compareDotted("1.1.1v", "1.1.1w")).toBe(-1);
    expect(compareDotted("9.3p1", "9.3p2")).toBe(-1);
    expect(compareDotted("9.3p10", "9.3p2")).toBe(1);
    expect(dottedComparator.valid("1.25.3")).toBe(true);
    expect(dottedComparator.valid("latest")).toBe(false);
    expect(dottedComparator.valid("")).toBe(false);
  });

  it("exposes dotted by its catalog name", () => {
    expect(comparatorByName("dotted")).toBe(dottedComparator);
    expect(comparatorByName("toString")).toBeUndefined();
  });

  it("a product candidate uses the comparator named by its catalog row", () => {
    const advisory = {
      ecosystem: "product",
      component: "f5:nginx",
      affected: [{ introduced: "1.0.0", fixed: "1.25.4" }],
      fixed_versions: [],
    } as never;
    const dep = { ecosystem: "product", name: "f5:nginx", version: "1.9.0", comparator: "dotted" };
    expect(matchAdvisory(dep, advisory)).toEqual({ affected: true, fixed_in: "1.25.4" });
    expect(matchAdvisory({ ...dep, version: "1.25.4" }, advisory)).toEqual({ affected: false });
    expect(matchAdvisory({ ...dep, comparator: "nope" }, advisory)).toEqual({ affected: false, skipped: "unsupported_ecosystem" });
    expect(matchAdvisory({ ...dep, comparator: undefined }, advisory).skipped).toBe("unsupported_ecosystem");
  });
});

describe("POST /v1/check with ecosystem product (TCS-124 T6)", async () => {
  const { exports } = await import("cloudflare:workers");
  const { seed, idFor } = await import("../routes/seed.tcs-3");
  const ADV = idFor("P124", 1);

  async function check(ip: string, dependencies: unknown[]) {
    const res = await exports.default.fetch("https://tocsin.test/v1/check", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify({ dependencies }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      checked: number;
      affected: { advisory_id: string; fixed_in: string | null; dependency: { name: string } }[];
      skipped: { reason: string; dependency?: { name: string } }[];
      coverage: { ecosystem: string; product?: string; since: string | null; complete: boolean }[];
    };
  }

  it("resolves the alias postgres and returns the fixed version for an affected version", async () => {
    await seed([{ id: ADV, cursor: 1_240_001, ecosystem: "product", component: "postgresql:postgresql" }]);
    await env.DB.prepare("UPDATE advisories SET doc_json = json_set(doc_json, '$.affected', json('[{\"introduced\":\"16.0\",\"fixed\":\"16.5\"}]')) WHERE id = ?")
      .bind(ADV)
      .run();
    const r = await check("192.0.2.124", [{ ecosystem: "product", name: "Postgres", version: "16.2" }]);
    expect(r.checked).toBe(1);
    expect(r.affected.map((a) => [a.advisory_id, a.fixed_in])).toEqual([[ADV, "16.5"]]);
    // TCS-138: coverage is per product. postgresql:postgresql has no imported
    // history, so its entry is complete: false (it was `true` here before,
    // which read every product as complete from the cvelist delta alone).
    const cov = r.coverage.find((c) => c.ecosystem === "product" && c.product === "postgresql:postgresql");
    expect(cov?.since).toBe("2026-12-15T03:26:44.333Z");
    expect(cov?.complete).toBe(false);
  });

  it("does not return the advisory for the fixed version", async () => {
    const r = await check("192.0.2.125", [{ ecosystem: "product", name: "postgres", version: "16.5" }]);
    expect(r.affected).toEqual([]);
  });

  it("answers an unknown product as skipped unknown_product", async () => {
    const r = await check("192.0.2.126", [{ ecosystem: "product", name: "no-such-thing", version: "1.0" }]);
    expect(r.checked).toBe(0);
    expect(r.skipped.map((s) => [s.reason, s.dependency?.name])).toEqual([["unknown_product", "no-such-thing"]]);
  });
});
