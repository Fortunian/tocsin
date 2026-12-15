import { describe, expect, it } from "vitest";
import { dottedComparator } from "../../src/check/match/dotted";
import { matchAdvisory, matcherEcosystems, NAMED_COMPARATORS, supportsEcosystem } from "../../src/check/match/index";
import type { Advisory } from "../../src/schema/advisory";

// TCS-124 T5: the `dotted` comparator of a catalog product, and the matcher
// hooks that use it (NAMED_COMPARATORS, the optional `cmp` of matchAdvisory,
// matcherEcosystems). The decision table has 2 or more cases on each side.
const { valid, compare } = dottedComparator;
const sign = (n: number) => Math.sign(n);

describe("dottedComparator (src/check/match/dotted.ts)", () => {
  it.each([
    ["1.25.3", "1.25.0"],
    ["9.8p1", "9.8"],
    ["1.1.1w", "1.1.1v"],
    ["3.0.0", "3.0.0-rc1"],
    ["3.0.0-rc1", "3.0.0-beta2"],
    ["1.10.0", "1.9.9"],
  ])("%s > %s", (a, b) => {
    expect(sign(compare(a, b))).toBe(1);
    expect(sign(compare(b, a))).toBe(-1);
  });

  it.each([
    ["9.8p1", "9.9"],
    ["3.0.0-beta2", "3.0.0-rc1"],
    ["3.0.0-RC1", "3.0.0"],
    ["1.0.0-alpha", "1.0.0-alpha2"],
  ])("%s < %s", (a, b) => {
    expect(sign(compare(a, b))).toBe(-1);
  });

  it.each([
    ["1.25", "1.25.0"],
    ["v1.28.3", "1.28.3"],
    ["17", "17.0.0"],
  ])("%s == %s", (a, b) => {
    expect(compare(a, b)).toBe(0);
    expect(compare(b, a)).toBe(0);
  });

  it.each(["1.25.3", "v1.28.3", "9.8p1", "1.1.1w", "3.0.0-rc1", "17"])("valid: %j", (v) => {
    expect(valid(v)).toBe(true);
  });

  it.each(["", "n/a", "unspecified", "all versions", "<1.2", "1.2 and earlier", "x.y"])("invalid: %j", (v) => {
    expect(valid(v)).toBe(false);
  });

  it("compare throws on a version that valid rejects", () => {
    expect(() => compare("n/a", "1.0")).toThrow(/invalid dotted version/);
  });
});

function productDoc(affected: Advisory["affected"], fixed_versions: string[] = []): Advisory {
  return {
    id: "tcs_01JTCS124D0TTED00000000000",
    cve_ids: ["CVE-2026-0001"],
    ecosystem: "product",
    component: "f5:nginx",
    affected,
    fixed_versions,
    severity: { label: "high" },
    exploited: false,
    published_at: "2026-12-15T00:00:00Z",
    modified_at: "2026-12-15T00:00:00Z",
    summary: "fixture",
    action: "fixture",
    references: [],
    sources: [{ source: "cvelist", source_id: "CVE-2026-0001|f5:nginx", url: "https://www.cve.org/CVERecord?id=CVE-2026-0001" }],
  };
}

describe("matcher hooks for named comparators (src/check/match/index.ts)", () => {
  it("NAMED_COMPARATORS holds dotted, and dotted is not a /v1/check ecosystem", () => {
    expect(NAMED_COMPARATORS.dotted).toBe(dottedComparator);
    expect(supportsEcosystem("dotted")).toBe(false);
    expect(supportsEcosystem("product")).toBe(false);
  });

  it("matchAdvisory with cmp uses it: affected below the fix, with fixed_in", () => {
    const doc = productDoc([{ introduced: "1.25.0", fixed: "1.25.4" }], ["1.25.4"]);
    const dep = { ecosystem: "product", name: "f5:nginx", version: "v1.25.3" };
    expect(matchAdvisory(dep, doc, NAMED_COMPARATORS.dotted)).toEqual({ affected: true, fixed_in: "1.25.4" });
    expect(matchAdvisory({ ...dep, version: "1.25.4" }, doc, NAMED_COMPARATORS.dotted)).toEqual({ affected: false });
    expect(matchAdvisory({ ...dep, version: "1.24" }, doc, NAMED_COMPARATORS.dotted)).toEqual({ affected: false });
  });

  it("matchAdvisory with cmp reports a free-text bound as invalid_range and a bad version as invalid_version", () => {
    const doc = productDoc([{ introduced: "0", last_affected: "all versions" }]);
    const dep = { ecosystem: "product", name: "f5:nginx", version: "1.25.3" };
    expect(matchAdvisory(dep, doc, NAMED_COMPARATORS.dotted)).toEqual({ affected: false, skipped: "invalid_range" });
    expect(matchAdvisory({ ...dep, version: "latest" }, doc, NAMED_COMPARATORS.dotted)).toEqual({
      affected: false,
      skipped: "invalid_version",
    });
  });

  it("matchAdvisory without cmp keeps its 2-argument behavior", () => {
    const doc = productDoc([{ introduced: "0", fixed: "1.25.4" }]);
    const dep = { ecosystem: "product", name: "f5:nginx", version: "1.25.3" };
    expect(matchAdvisory(dep, doc)).toEqual({ affected: false, skipped: "unsupported_ecosystem" });
    // A different component is never a match, with or without cmp.
    expect(matchAdvisory({ ...dep, name: "f5:other" }, doc, NAMED_COMPARATORS.dotted)).toEqual({ affected: false });
  });

  it("matcherEcosystems lists the ecosystem names of the comparator map, not the named comparators", () => {
    const names = matcherEcosystems();
    for (const n of ["npm", "node", "PyPI", "Go", "go", "Maven", "NuGet", "Hex", "Pub", "Alpine", "Debian"]) {
      expect(names).toContain(n);
    }
    expect(names).not.toContain("dotted");
    expect(names).not.toContain("product");
  });
});
