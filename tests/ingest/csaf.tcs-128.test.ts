import { describe, expect, it } from "vitest";
import { advisoriesOf, aliasKeys, CsafFormatError, parseChanges, parseCsaf, rangesOfVersion } from "../../src/ingest/csaf";
import { csaf } from "./csaf-fake.tcs-128";

// TCS-128: the shared CSAF reader (pure functions, no DB, no network).
describe("csaf reader", () => {
  it("maps version forms to OSV ranges", () => {
    expect(rangesOfVersion("vers:fortios/>=7.4.0|<7.4.3", true)).toEqual([{ introduced: "7.4.0", fixed: "7.4.3" }]);
    expect(rangesOfVersion("<11.1.2-h3", true)).toEqual([{ introduced: "0", fixed: "11.1.2-h3" }]);
    expect(rangesOfVersion(">=7.2.0 <=7.2.8", true)).toEqual([{ introduced: "7.2.0", last_affected: "7.2.8" }]);
    expect(rangesOfVersion("17.9.4a", false)).toEqual([{ introduced: "17.9.4a", last_affected: "17.9.4a" }]);
    expect(rangesOfVersion("all versions before the spring release", true)).toBeNull();
  });

  it("rejects a document that is not CSAF 2.x", () => {
    expect(() => parseCsaf({ hello: "world" })).toThrow(CsafFormatError);
    expect(() => parseCsaf({ document: { csaf_version: "1.2" } })).toThrow(CsafFormatError);
  });

  it("writes one row per catalog product, fixed list from product_status.fixed, and skips products outside the catalog", () => {
    const doc = parseCsaf(
      csaf({
        id: "FG-IR-26-001",
        vendor: "Fortinet",
        product: "FortiOS",
        cve: "CVE-2026-1",
        affected: [{ pid: "A1", version: "vers:fortios/>=7.4.0|<7.4.3", range: true }],
        fixed: [{ pid: "F1", version: "7.4.3" }],
        others: [{ product: "FortiWeb", pid: "W1", version: "7.0.1" }],
      }),
    );
    expect(aliasKeys(doc)).toContain("fortios");
    expect(aliasKeys(doc)).toContain("fortiweb");
    const warnings: string[] = [];
    const rows = advisoriesOf(doc, new Map([["fortios", "fortinet:fortios"]]), "vendor-fortinet", warnings);
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceId).toBe("CVE-2026-1|fortinet:fortios");
    expect(rows[0].doc.affected).toEqual([{ introduced: "7.4.0", fixed: "7.4.3" }]);
    expect(rows[0].doc.fixed_versions).toEqual(["7.4.3"]);
    expect(rows[0].doc.severity).toEqual({ score: 9.8, label: "critical" });
    expect(warnings).toEqual([]);
  });

  it("stores free-text versions as affected [] with a warning; a CVE-less vuln keys on the tracking id", () => {
    const doc = parseCsaf(csaf({ id: "PAN-SA-1", vendor: "Palo Alto Networks", product: "PAN-OS", affected: [{ pid: "A", version: "see the advisory", range: true }], fixed: [] }));
    const warnings: string[] = [];
    const rows = advisoriesOf(doc, new Map([["pan-os", "paloaltonetworks:pan-os"]]), "vendor-paloalto", warnings);
    expect(rows[0].sourceId).toBe("PAN-SA-1|paloaltonetworks:pan-os");
    expect(rows[0].doc.cve_ids).toEqual([]);
    expect(rows[0].doc.affected).toEqual([]);
    expect(warnings[0]).toMatch(/not a version range/);
  });

  it("reads the changes.csv index", () => {
    expect(parseChanges('"2026/a.json","2026-12-01T00:00:00Z"\n\n"2026/b.json","2026-12-02T00:00:00Z"')).toEqual([
      { path: "2026/a.json", time: "2026-12-01T00:00:00Z" },
      { path: "2026/b.json", time: "2026-12-02T00:00:00Z" },
    ]);
  });
});
