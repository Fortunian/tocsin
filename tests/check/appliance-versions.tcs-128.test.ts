import { describe, expect, it } from "vitest";
import { fortiosComparator, iosxeComparator, panosComparator } from "../../src/check/match/appliance";
import { comparatorByName, comparatorEcosystems } from "../../src/check/match/index";

const sorted = (c: { compare(a: string, b: string): number }, xs: string[]) => [...xs].sort((a, b) => c.compare(a, b));

describe("appliance comparators (TCS-128)", () => {
  it("fortios orders dotted numeric parts numerically", () => {
    expect(fortiosComparator.compare("7.4.3", "7.4.10")).toBeLessThan(0);
    expect(fortiosComparator.compare("7.4.10", "7.4.3")).toBeGreaterThan(0);
    expect(fortiosComparator.compare("7.2.0", "7.2.0")).toBe(0);
    expect(sorted(fortiosComparator, ["7.4.10", "6.4.15", "7.4.3", "7.0.0"])).toEqual(["6.4.15", "7.0.0", "7.4.3", "7.4.10"]);
  });
  it("fortios rejects non-numeric versions", () => {
    for (const v of ["7.4.x", "7.4.3a", "", "v7.4", "7..4", "7.4.3-h1"]) expect(fortiosComparator.valid(v)).toBe(false);
    expect(fortiosComparator.valid("7.4.3")).toBe(true);
  });
  it("iosxe puts bare release before lettered build", () => {
    expect(sorted(iosxeComparator, ["17.9.5", "17.9.4a", "17.9.4", "17.9.10"])).toEqual(["17.9.4", "17.9.4a", "17.9.5", "17.9.10"]);
    expect(iosxeComparator.compare("17.9.4a", "17.9.4b")).toBeLessThan(0);
    expect(iosxeComparator.valid("9.16.3.23")).toBe(true);
    for (const v of ["17.9.x", "17.9.4A", "17.9.4ab", "17.9.4-h1", ""]) expect(iosxeComparator.valid(v)).toBe(false);
  });
  it("panos puts bare release before hotfixes", () => {
    expect(sorted(panosComparator, ["11.1.3", "11.1.2-h4", "11.1.2", "11.1.2-h3", "11.1.2-h10"])).toEqual([
      "11.1.2", "11.1.2-h3", "11.1.2-h4", "11.1.2-h10", "11.1.3",
    ]);
    for (const v of ["11.1.x", "11.1.2h3", "11.1.2-h", "11.1.2a", ""]) expect(panosComparator.valid(v)).toBe(false);
  });
  it("registered by name and not offered as an ecosystem", () => {
    expect(comparatorByName("fortios")).toBe(fortiosComparator);
    expect(comparatorByName("iosxe")).toBe(iosxeComparator);
    expect(comparatorByName("panos")).toBe(panosComparator);
    for (const k of ["fortios", "iosxe", "panos"]) expect(comparatorEcosystems()).not.toContain(k);
  });
});
