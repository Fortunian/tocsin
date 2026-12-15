import { describe, expect, it } from "vitest";
import { validateAdvisory, type Advisory } from "../../src/schema/advisory";

// TCS-124 T6: schema/advisory.v1.json gains one optional object
// `product {vendor, product, cpe?}`, additionalProperties false. The check
// runs through the generated validator that upsertAdvisory uses.
const base: Advisory = {
  id: "tcs_01JTCS124SCHEMA00000000000",
  cve_ids: ["CVE-2026-0001"],
  ecosystem: "product",
  component: "f5:nginx",
  affected: [{ introduced: "1.25.0", fixed: "1.25.4" }],
  fixed_versions: ["1.25.4"],
  severity: { label: "high" },
  exploited: false,
  published_at: "2026-12-15T00:00:00Z",
  modified_at: "2026-12-15T00:00:00Z",
  summary: "fixture",
  action: "Upgrade nginx to 1.25.4 or later.",
  references: ["https://www.cve.org/CVERecord?id=CVE-2026-0001"],
  sources: [{ source: "cvelist", source_id: "CVE-2026-0001|f5:nginx", url: "https://www.cve.org/CVERecord?id=CVE-2026-0001" }],
};

describe("advisory schema: optional product (TCS-124)", () => {
  it("accepts a doc without product (additive change)", () => {
    expect(validateAdvisory(base)).toMatchObject({ ok: true });
  });

  it("accepts a doc with product {vendor, product}", () => {
    expect(validateAdvisory({ ...base, product: { vendor: "F5", product: "NGINX Open Source" } })).toMatchObject({ ok: true });
  });

  it("accepts a doc with product {vendor, product, cpe}", () => {
    const product = { vendor: "F5", product: "NGINX Open Source", cpe: "cpe:2.3:a:f5:nginx:*:*:*:*:*:*:*:*" };
    expect(validateAdvisory({ ...base, product })).toMatchObject({ ok: true });
  });

  it("rejects product: {vendor: 'x'} (product is required)", () => {
    const r = validateAdvisory({ ...base, product: { vendor: "x" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/\/product .*product/);
  });

  it("rejects an extra key, a non-string field and an empty vendor", () => {
    expect(validateAdvisory({ ...base, product: { vendor: "x", product: "y", version: "1" } }).ok).toBe(false);
    expect(validateAdvisory({ ...base, product: { vendor: "x", product: "y", cpe: 3 } }).ok).toBe(false);
    expect(validateAdvisory({ ...base, product: { vendor: "", product: "y" } }).ok).toBe(false);
    expect(validateAdvisory({ ...base, product: "f5:nginx" }).ok).toBe(false);
  });
});
