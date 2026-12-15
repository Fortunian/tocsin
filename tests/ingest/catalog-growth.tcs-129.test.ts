import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { comparatorByName } from "../../src/check/match";

// TCS-129: migration 0044 grows product_catalog to about 150 rows.
interface Row {
  id: string;
  family: string;
  comparator: string;
  enabled: number;
}

describe("product catalog growth (migration 0044)", () => {
  it("has at least 140 enabled products, each with a known comparator, a CPE-shaped id and its self alias", async () => {
    const { results } = await env.DB.prepare("SELECT id, family, comparator, enabled FROM product_catalog").all<Row>();
    const enabled = results.filter((r) => r.enabled === 1);
    expect(enabled.length).toBeGreaterThanOrEqual(140);
    for (const r of results) {
      expect(comparatorByName(r.comparator), r.id).toBeDefined();
      expect(r.id).toMatch(/^[a-z0-9_.-]+:[a-z0-9_.+-]+$/);
      expect(["software", "appliance", "os"]).toContain(r.family);
    }
    const { results: self } = await env.DB.prepare("SELECT c.id FROM product_catalog c LEFT JOIN product_aliases a ON a.alias = c.id AND a.product_id = c.id WHERE a.alias IS NULL").all<{ id: string }>();
    expect(self).toEqual([]);
  });

  it("every alias is trimmed and lowercased and points to a catalog row", async () => {
    const { results } = await env.DB.prepare("SELECT a.alias, a.product_id, c.id FROM product_aliases a LEFT JOIN product_catalog c ON c.id = a.product_id").all<{ alias: string; product_id: string; id: string | null }>();
    for (const r of results) {
      expect(r.alias).toBe(r.alias.trim().toLowerCase());
      expect(r.id, r.alias).not.toBeNull();
    }
  });

  it("the common self-hosted names resolve: traefik, caddy, tomcat, wordpress, nextcloud, keycloak, minio, etcd, consul, zabbix, prometheus", async () => {
    const names = ["traefik", "caddy", "tomcat", "wordpress", "nextcloud", "keycloak", "minio", "etcd", "consul", "zabbix", "prometheus"];
    const { results } = await env.DB.prepare("SELECT a.alias FROM json_each(?) k CROSS JOIN product_aliases a ON a.alias = k.value JOIN product_catalog c ON c.id = a.product_id WHERE c.enabled = 1")
      .bind(JSON.stringify(names))
      .all<{ alias: string }>();
    expect(results.map((r) => r.alias).sort()).toEqual([...names].sort());
  });
});
