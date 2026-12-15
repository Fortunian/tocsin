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
import { NAMED_COMPARATORS } from "../../src/check/match/index";
import { normalizeCveRecord, recordKeys, type ResolvedProduct } from "../../src/ingest/cvelist-normalize";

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

// The real CVE 5 records the CNA pair aliases of migration 0039 come from
// (tests/fixtures/cvelist/README.md), and the catalog product each one must
// resolve to. CVE-2024-7347 and CVE-2021-23017 (nginx) are in the parent folder.
const CATALOG_RECORDS = import.meta.glob<unknown>("../fixtures/cvelist/catalog/*.json", { eager: true, import: "default" });
const RECORD_PRODUCT: Record<string, string> = {
  "CVE-2023-2727": "kubernetes:kubernetes",
  "CVE-2023-46118": "vmware:rabbitmq",
  "CVE-2023-52969": "mariadb:mariadb",
  "CVE-2023-7028": "gitlab:gitlab",
  "CVE-2024-10979": "postgresql:postgresql",
  "CVE-2024-1351": "mongodb:mongodb",
  "CVE-2024-2048": "hashicorp:vault",
  "CVE-2024-21096": "oracle:mysql",
  "CVE-2024-23450": "elastic:elasticsearch",
  "CVE-2024-23897": "jenkins:jenkins",
  "CVE-2024-24557": "mobyproject:moby",
  "CVE-2024-27309": "apache:kafka",
  "CVE-2024-31449": "redis:redis",
  "CVE-2024-38476": "apache:http_server",
  "CVE-2024-40635": "linuxfoundation:containerd",
  "CVE-2024-5535": "openssl:openssl",
  "CVE-2024-9264": "grafana:grafana",
  "CVE-2025-11230": "haproxy:haproxy",
  "CVE-2025-32728": "openbsd:openssh",
};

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
      cnaPairKey("Oracle Corporation", "MySQL Server"), // CVE-2024-21096
      cnaPairKey("MariaDB", "MariaDB"), // CVE-2023-52969
      cnaPairKey("redis", "redis"), // CVE-2024-31449
      cnaPairKey("MongoDB Inc", "MongoDB Server"), // CVE-2024-1351
      cnaPairKey("OpenBSD", "OpenSSH"), // CVE-2025-32728
      cnaPairKey("HAProxy Technologies", "HAProxy Community Edition"), // CVE-2025-11230
      cnaPairKey("Kubernetes", "Kubernetes"), // CVE-2023-2727
      cnaPairKey("moby", "moby"), // CVE-2024-24557
      cnaPairKey("containerd", "containerd"), // CVE-2024-40635
      cnaPairKey("Elastic", "Elasticsearch"), // CVE-2024-23450
      cnaPairKey("rabbitmq", "rabbitmq-server"), // CVE-2023-46118
      cnaPairKey("Apache Software Foundation", "Apache Kafka"), // CVE-2024-27309
      cnaPairKey("Grafana", "Grafana"), // CVE-2024-9264
      cnaPairKey("GitLab", "GitLab"), // CVE-2023-7028
      cnaPairKey("Jenkins Project", "Jenkins"), // CVE-2024-23897
      cnaPairKey("HashiCorp", "Vault"), // CVE-2024-2048
    ]);
    expect(Object.fromEntries(rows.map((r) => [r.alias, r.product_id]))).toEqual({
      "f5|nginx open source": "f5:nginx",
      "n/a|postgresql": "postgresql:postgresql",
      "openssl|openssl": "openssl:openssl",
      "apache software foundation|apache http server": "apache:http_server",
      "n/a|nginx web server, nginx plus": "f5:nginx",
      "oracle corporation|mysql server": "oracle:mysql",
      "mariadb|mariadb": "mariadb:mariadb",
      "redis|redis": "redis:redis",
      "mongodb inc|mongodb server": "mongodb:mongodb",
      "openbsd|openssh": "openbsd:openssh",
      "haproxy technologies|haproxy community edition": "haproxy:haproxy",
      "kubernetes|kubernetes": "kubernetes:kubernetes",
      "moby|moby": "mobyproject:moby",
      "containerd|containerd": "linuxfoundation:containerd",
      "elastic|elasticsearch": "elastic:elasticsearch",
      "rabbitmq|rabbitmq-server": "vmware:rabbitmq",
      "apache software foundation|apache kafka": "apache:kafka",
      "grafana|grafana": "grafana:grafana",
      "gitlab|gitlab": "gitlab:gitlab",
      "jenkins project|jenkins": "jenkins:jenkins",
      "hashicorp|vault": "hashicorp:vault",
    });
  });

  it("every catalog product has a real CVE record that resolves to it and makes one doc (no product from memory)", async () => {
    const byFile = Object.fromEntries(Object.entries(CATALOG_RECORDS).map(([path, rec]) => [path.replace(/^.*\/(CVE-[\d-]+)\.json$/, "$1"), rec]));
    expect(Object.keys(byFile).sort()).toEqual(Object.keys(RECORD_PRODUCT).sort());
    // With nginx (CVE-2024-7347, in the parent folder) every catalog id is covered.
    expect([...new Set([...Object.values(RECORD_PRODUCT), "f5:nginx"])].sort()).toEqual(CATALOG_IDS);
    for (const [cve, productId] of Object.entries(RECORD_PRODUCT)) {
      const record = byFile[cve];
      const { results } = await env.DB.prepare(PRODUCT_SQL.resolveAliases).bind(JSON.stringify(recordKeys(record))).all<ResolvedProduct & { alias: string }>();
      const resolved = new Map(results.map((r) => [r.alias, r]));
      const out = normalizeCveRecord(record, resolved, (n) => (Object.hasOwn(NAMED_COMPARATORS, n) ? NAMED_COMPARATORS[n] : undefined));
      expect(out.cveId, cve).toBe(cve);
      expect(out.docs.map((d) => d.doc.component), cve).toEqual([productId]);
      expect(out.docs[0].key.source_id, cve).toBe(`${cve}|${productId}`);
      expect(out.docs[0].doc.affected.length, cve).toBeGreaterThan(0);
    }
    // Jenkins writes defaultStatus "affected" with only "unaffected" spans; the doc holds the gaps.
    const jenkins = byFile["CVE-2024-23897"];
    const { results } = await env.DB.prepare(PRODUCT_SQL.resolveAliases).bind(JSON.stringify(recordKeys(jenkins))).all<ResolvedProduct & { alias: string }>();
    const out = normalizeCveRecord(jenkins, new Map(results.map((r) => [r.alias, r])), (n) => NAMED_COMPARATORS[n as keyof typeof NAMED_COMPARATORS]);
    expect(out.docs[0].doc.affected).toEqual([
      { introduced: "1.606", fixed: "2.426.3" },
      { introduced: "2.427.0", fixed: "2.440.1" },
      { introduced: "2.441.0", fixed: "2.442" },
    ]);
    expect(out.warnings).toEqual([]);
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
      seed_cve_ids: [
        "CVE-2023-2727", "CVE-2023-46118", "CVE-2023-52969", "CVE-2023-7028", "CVE-2024-10979",
        "CVE-2024-1351", "CVE-2024-2048", "CVE-2024-21096", "CVE-2024-23450", "CVE-2024-23897",
        "CVE-2024-24557", "CVE-2024-27309", "CVE-2024-31449", "CVE-2024-38476", "CVE-2024-40635",
        "CVE-2024-5535", "CVE-2024-7347", "CVE-2024-9264", "CVE-2025-11230", "CVE-2025-32728",
      ],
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
