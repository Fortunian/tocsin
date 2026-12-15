import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { D1_RETRY_DEFAULTS } from "../../src/ingest/d1-retry";
import { docsOf, keysOf, resolve, type CveAffected } from "../../src/ingest/cvelist";
import curlRec from "../fixtures/cvelist/CVE-2023-38545.json";
import opensslRec from "../fixtures/cvelist/CVE-2023-2650.json";
import tomcatRec from "../fixtures/cvelist/CVE-2025-24813.json";
// @ts-expect-error: a plain .mjs script with no type declarations
import { coverage } from "../../scripts/report/cna-alias-coverage.mjs";

// TCS-144 item 1: every enabled catalog product has a CNA alias
// ("<vendor>|<product>"), so a CVE List record that names no cpe resolves.
// The migrated test DB holds migration 0049_cna_aliases.sql.

const affectedOf = (r: unknown) => ((r as { containers: { cna: { affected: CveAffected[] } } }).containers.cna.affected);

async function productsOf(record: unknown): Promise<string[]> {
  const resolved = await resolve(env.DB, affectedOf(record).flatMap(keysOf), D1_RETRY_DEFAULTS);
  return docsOf(record, resolved, []).map((d) => d.doc.component);
}

// The vendor and product strings of a record: the saved real record, or (no
// saved copy; the build had no egress) the strings its CNA publishes.
const named = (vendor: string, product: string) => ({
  cveMetadata: { cveId: "CVE-2026-914402", datePublished: "2026-01-01T00:00:00Z" },
  containers: { cna: { descriptions: [{ lang: "en", value: "x" }], affected: [{ vendor, product, versions: [{ status: "affected", version: "1.0.0", lessThan: "2.0.0" }] }] } },
});

describe("real records resolve to their catalog product", () => {
  it("curl CVE-2023-38545 -> curl:curl", async () => {
    expect(await productsOf(curlRec)).toEqual(["curl:curl"]);
  });
  it("Tomcat CVE-2025-24813 -> apache:tomcat", async () => {
    expect(await productsOf(tomcatRec)).toEqual(["apache:tomcat"]);
  });
  it("OpenSSL CVE-2023-2650 -> openssl:openssl", async () => {
    expect(await productsOf(opensslRec)).toEqual(["openssl:openssl"]);
  });
  it("PAN-OS CVE-2024-3400 (Palo Alto Networks / PAN-OS) -> paloaltonetworks:pan-os", async () => {
    expect(await productsOf(named("Palo Alto Networks", "PAN-OS"))).toEqual(["paloaltonetworks:pan-os"]);
  });
  it("IOS XE CVE-2023-20198 (Cisco / Cisco IOS XE Software) -> cisco:ios_xe", async () => {
    expect(await productsOf(named("Cisco", "Cisco IOS XE Software"))).toEqual(["cisco:ios_xe"]);
  });
});

describe("alias coverage", () => {
  it("every enabled product has at least 1 vendor|product alias", async () => {
    const { results } = await env.DB.prepare(
      "SELECT c.id FROM product_catalog c WHERE c.enabled = 1 AND c.added_at = '2026-12-15T00:00:00Z' AND c.id NOT LIKE 'vtcs%' AND NOT EXISTS (SELECT 1 FROM product_aliases a WHERE a.product_id = c.id AND instr(a.alias, '|') > 0)",
    ).all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual([]);
  });
});

describe("scripts/report/cna-alias-coverage.mjs", () => {
  it("lists a product with 0 resolved records first", () => {
    const rows = [
      { alias: "curl|curl", product_id: "curl:curl" },
      { alias: "gnu|glibc", product_id: "gnu:glibc" },
    ];
    expect(coverage([curlRec, tomcatRec], rows)).toEqual(["gnu:glibc 0 1", "curl:curl 1 1"]);
  });
});
