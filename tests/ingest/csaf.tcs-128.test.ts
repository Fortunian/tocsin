import { describe, expect, it } from "vitest";
import { CsafFormatError, docsOfCsaf, indexOf, leavesOf, rangeOf } from "../../src/ingest/csaf";
import fortinet from "../fixtures/vendor-fortinet/fg-ir-24-015.json";

// TCS-128: the shared CSAF reader.
describe("csaf reader", () => {
  it("maps the range forms to OSV ranges", () => {
    expect(rangeOf("vers:fortios/>=7.4.0|<7.4.3")).toEqual([{ introduced: "7.4.0", fixed: "7.4.3" }]);
    expect(rangeOf("vers:fortios/>=7.0.0|<=7.0.15")).toEqual([{ introduced: "7.0.0", last_affected: "7.0.15" }]);
    expect(rangeOf("<11.1.2-h3")).toEqual([{ introduced: "0", fixed: "11.1.2-h3" }]);
    expect(rangeOf(">=11.0.0 <11.0.4-h1")).toEqual([{ introduced: "11.0.0", fixed: "11.0.4-h1" }]);
    expect(rangeOf("17.9.4a")).toEqual([{ introduced: "17.9.4a", last_affected: "17.9.4a" }]);
    expect(rangeOf("all versions before the fix")).toBeNull();
    expect(rangeOf(">=7.0.0")).toBeNull();
  });

  it("a free-text range is stored with affected [] and a warning, never dropped", () => {
    const doc = JSON.parse(JSON.stringify(fortinet));
    doc.product_tree.branches[0].branches[0].branches[0].name = "7.4 all versions";
    const warnings: string[] = [];
    const leaves = leavesOf(doc);
    const out = docsOfCsaf(doc, leaves, new Map([["fortios", "fortinet:fortios"]]), "vendor-fortinet", warnings);
    expect(out).toHaveLength(1);
    expect(out[0].doc.affected).toEqual([]);
    expect(out[0].doc.action).toMatch(/^Check the advisory/);
    expect(warnings.join(" ")).toMatch(/not a version range/);
  });

  it("an unresolved product makes no advisory", () => {
    const leaves = leavesOf(fortinet);
    expect(docsOfCsaf(fortinet, leaves, new Map(), "vendor-fortinet", [])).toEqual([]);
  });

  it("refuses a document that is not CSAF", () => {
    expect(() => leavesOf({ hello: 1 })).toThrow(CsafFormatError);
  });

  it("reads changes.csv in timestamp order", () => {
    expect(indexOf('"b.json","2024-02-01T00:00:00Z"\n"a.json","2024-01-01T00:00:00Z"\nbad\n')).toEqual([
      { path: "a.json", updated: "2024-01-01T00:00:00Z" },
      { path: "b.json", updated: "2024-02-01T00:00:00Z" },
    ]);
  });
});
