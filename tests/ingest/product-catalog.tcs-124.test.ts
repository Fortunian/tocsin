import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  cnaPairKey,
  COMPARATOR_NAMES,
  FAMILIES,
  isComparatorName,
  isFamily,
  PRODUCT_SQL,
  productAliasKey,
} from "../../src/ingest/product-catalog";

// TCS-124 T1 + T2: migration 0039 (product_catalog, product_aliases, the
// cvelist sources row) and the catalog helpers that read it.

const MIGRATION = "0039_product_catalog.sql";

const CATALOG_IDS = [
  "apache:http_server",
  "apache:kafka",
  "elastic:elasticsearch",
  "f5:nginx",
  "gitlab:gitlab",
  "grafana:grafana",
  "haproxy:haproxy",
  "hashicorp:vault",
  "jenkins:jenkins",
  "kubernetes:kubernetes",
  "linuxfoundation:containerd",
  "mariadb:mariadb",
  "mobyproject:moby",
  "mongodb:mongodb",
  "openbsd:openssh",
  "openssl:openssl",
  "oracle:mysql",
  "postgresql:postgresql",
  "redis:redis",
  "vmware:rabbitmq",
];

type Resolved = { alias: string; product_id: string; comparator: string };

async function resolve(names: string[]): Promise<Resolved[]> {
  const keys = names.map(productAliasKey);
  const { results } = await env.DB.prepare(PRODUCT_SQL.resolveAliases).bind(JSON.stringify(keys)).all<Resolved>();
  return results;
}

async function snapshot(): Promise<{ catalog: unknown[]; aliases: unknown[]; sources: unknown[] }> {
  const [c, a, s] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM product_catalog ORDER BY id"),
    env.DB.prepare("SELECT * FROM product_aliases ORDER BY alias"),
    env.DB.prepare("SELECT id, kind, enabled, config_json FROM sources ORDER BY id"),
  ]);
  return { catalog: c.results, aliases: a.results, sources: s.results };
}

describe("migration 0039: product_catalog and product_aliases", () => {
  it("seeds 20 enabled products, each with a valid family and a named comparator", async () => {
    const { results } = await env.DB.prepare(
      "SELECT id, display_name, family, comparator, enabled, added_at FROM product_catalog ORDER BY id",
    ).all<{ id: string; display_name: string; family: string; comparator: string; enabled: number; added_at: string }>();
    expect(results.map((r) => r.id)).toEqual(CATALOG_IDS);
    for (const r of results) {
      expect(r.enabled).toBe(1);
      expect(isFamily(r.family)).toBe(true);
      expect(FAMILIES).toContain(r.family);
      expect(isComparatorName(r.comparator)).toBe(true);
      expect(COMPARATOR_NAMES).toContain(r.comparator);
      expect(r.display_name.trim().length).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(r.added_at))).toBe(false);
    }
  });

  it("has an alias row for each catalog id, every alias normalized, every product_id a catalog row", async () => {
    const { results } = await env.DB.prepare("SELECT alias, product_id FROM product_aliases").all<{
      alias: string;
      product_id: string;
    }>();
    const byAlias = new Map(results.map((r) => [r.alias, r.product_id]));
    for (const id of CATALOG_IDS) expect(byAlias.get(id)).toBe(id);
    for (const r of results) {
      expect(r.alias).toBe(productAliasKey(r.alias));
      expect(CATALOG_IDS).toContain(r.product_id);
    }
  });

  it("seeds the CNA pair aliases read from the real CVE records named in the migration header", async () => {
    const rows = await resolve([
      cnaPairKey("F5", "NGINX Open Source"), // CVE-2024-7347
      cnaPairKey("n/a", "PostgreSQL"), // CVE-2024-10979
      cnaPairKey("OpenSSL", "OpenSSL"), // CVE-2024-5535
      cnaPairKey("Apache Software Foundation", "Apache HTTP Server"), // CVE-2024-38476
      cnaPairKey("n/a", "Nginx Web Server, Nginx Plus"), // CVE-2021-23017 (tests/fixtures/cvelist)
    ]);
    expect(Object.fromEntries(rows.map((r) => [r.alias, r.product_id]))).toEqual({
      "f5|nginx open source": "f5:nginx",
      "n/a|postgresql": "postgresql:postgresql",
      "openssl|openssl": "openssl:openssl",
      "apache software foundation|apache http server": "apache:http_server",
      "n/a|nginx web server, nginx plus": "f5:nginx",
    });
  });

  it("seeds the cvelist sources row with its per-tick caps and the seed CVE ids", async () => {
    const row = await env.DB.prepare("SELECT kind, enabled, config_json FROM sources WHERE id = 'cvelist'").first<{
      kind: string;
      enabled: number;
      config_json: string;
    }>();
    expect(row).not.toBeNull();
    expect(row!.kind).toBe("cvelist");
    expect(row!.enabled).toBe(1);
    expect(JSON.parse(row!.config_json)).toEqual({
      max_commits_per_tick: 20,
      max_records_per_tick: 150,
      max_writes_per_tick: 200,
      file_pages_per_tick: 5,
      seed_cve_ids: ["CVE-2024-10979", "CVE-2024-38476", "CVE-2024-5535", "CVE-2024-7347"],
    });
  });

  it("a re-run of 0039 adds 0 rows and edits no row", async () => {
    // Change one seeded row first: a re-run must not put the seed value back.
    await env.DB.prepare("UPDATE product_catalog SET display_name = 'nginx (edited)' WHERE id = 'f5:nginx'").run();
    const before = await snapshot();
    expect(before.catalog).toHaveLength(20);
    expect(before.aliases.length).toBeGreaterThanOrEqual(20);
    const m = env.TEST_MIGRATIONS.find((x) => x.name === MIGRATION);
    expect(m).toBeDefined();
    for (const q of m!.queries) await env.DB.prepare(q).run();
    expect(await snapshot()).toEqual(before);
  });
});

describe("catalog helpers", () => {
  it("productAliasKey trims and lowercases, so 'Postgres ' resolves to postgresql:postgresql (inverse case)", async () => {
    expect(productAliasKey("  Postgres ")).toBe("postgres");
    const rows = await resolve(["POSTGRES ", "Nginx", "F5:NGINX", "K8s"]);
    expect(Object.fromEntries(rows.map((r) => [r.alias, [r.product_id, r.comparator]]))).toEqual({
      postgres: ["postgresql:postgresql", "dotted"],
      nginx: ["f5:nginx", "dotted"],
      "f5:nginx": ["f5:nginx", "dotted"],
      k8s: ["kubernetes:kubernetes", "dotted"],
    });
  });

  it("cnaPairKey('F5','NGINX Open Source') equals the seeded alias", async () => {
    expect(cnaPairKey("F5", "NGINX Open Source")).toBe("f5|nginx open source");
    expect(cnaPairKey(" F5 ", " NGINX Open Source ")).toBe("f5|nginx open source");
    const row = await env.DB.prepare("SELECT product_id FROM product_aliases WHERE alias = ?")
      .bind(cnaPairKey("F5", "NGINX Open Source"))
      .first<{ product_id: string }>();
    expect(row?.product_id).toBe("f5:nginx");
  });

  it("a name with no alias row, and an alias of a disabled row, resolve to nothing", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES ('tcs124:disabled', 'Disabled fixture', 'software', 'dotted', 0, '2026-12-15T00:00:00Z')",
      ),
      env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES ('disabled-fixture', 'tcs124:disabled')"),
    ]);
    expect(await resolve(["disabled-fixture", "tcs124:disabled"])).toEqual([]);
    expect(await resolve(["nginx-ui", "vault-ui", "f5|nginx plus", "nginx open source"])).toEqual([]);
    // Enabling the row makes the same alias resolve: the empty answer above is the enabled filter.
    await env.DB.prepare("UPDATE product_catalog SET enabled = 1 WHERE id = 'tcs124:disabled'").run();
    expect((await resolve(["disabled-fixture"])).map((r) => r.product_id)).toEqual(["tcs124:disabled"]);
  });

  it("validates family and comparator names in code (no CHECK list)", () => {
    expect([...FAMILIES]).toEqual(["software", "appliance", "os"]);
    expect(isFamily("os")).toBe(true);
    expect(isFamily("firmware")).toBe(false);
    expect(isFamily("Software")).toBe(false);
    expect(isComparatorName("dotted")).toBe(true);
    expect(isComparatorName("semver")).toBe(false);
    expect(isComparatorName("toString")).toBe(false);
  });
});
