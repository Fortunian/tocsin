import { describe, expect, it } from "vitest";
import { comparatorByName, comparatorEcosystems, matchAdvisory } from "../../src/check/match";
import type { Comparator } from "../../src/check/match/types";

function ordered(cmp: Comparator, list: string[]) {
  for (let i = 0; i + 1 < list.length; i++) {
    expect(cmp.compare(list[i], list[i + 1]), `${list[i]} < ${list[i + 1]}`).toBe(-1);
    expect(cmp.compare(list[i + 1], list[i])).toBe(1);
    expect(cmp.compare(list[i], list[i])).toBe(0);
  }
}

const get = (n: string) => {
  const c = comparatorByName(n);
  if (!c) throw new Error(`no comparator ${n}`);
  return c;
};

describe("appliance comparators (TCS-128)", () => {
  it("fortios orders dotted numeric parts", () => {
    const c = get("fortios");
    ordered(c, ["6.4.15", "7.0.0", "7.4.3", "7.4.10", "7.6.0"]);
    for (const bad of ["7.4.x", "7.4.3a", "v7.4.3-h1", "", "7..4"]) expect(c.valid(bad), bad).toBe(false);
  });

  it("iosxe puts a bare release before its lettered rebuilds", () => {
    const c = get("iosxe");
    ordered(c, ["16.12.10", "17.9.4", "17.9.4a", "17.9.4b", "17.9.5", "17.12.1"]);
    ordered(c, ["9.16.3.23", "9.18.4"]);
    for (const bad of ["17.9.4A", "17.9.x", "17.9.4-h1", "17.9.4aa", ""]) expect(c.valid(bad), bad).toBe(false);
  });

  it("panos puts a bare release before its hotfixes", () => {
    const c = get("panos");
    ordered(c, ["10.2.9-h1", "11.1.2", "11.1.2-h3", "11.1.2-h4", "11.1.2-h10", "11.1.3"]);
    for (const bad of ["11.1.2-h", "11.1.2h3", "11.1.x", "11.1.2a", ""]) expect(c.valid(bad), bad).toBe(false);
  });

  it("comparator names are not listed as ecosystems", () => {
    const eco = comparatorEcosystems();
    for (const n of ["fortios", "iosxe", "panos"]) expect(eco).not.toContain(n);
  });

  it("a product dependency uses the named comparator through matchAdvisory", () => {
    const adv = {
      ecosystem: "product",
      component: "PAN-OS",
      affected: [{ introduced: "11.1.0", fixed: "11.1.2-h3" }],
      fixed_versions: [],
    } as never;
    expect(matchAdvisory({ ecosystem: "product", name: "PAN-OS", version: "11.1.2-h1", comparator: "panos" }, adv)).toEqual({ affected: true, fixed_in: "11.1.2-h3" });
    expect(matchAdvisory({ ecosystem: "product", name: "PAN-OS", version: "11.1.2-h3", comparator: "panos" }, adv)).toEqual({ affected: false });
    expect(matchAdvisory({ ecosystem: "product", name: "PAN-OS", version: "11.1.x", comparator: "panos" }, adv).skipped).toBe("invalid_version");
  });
});
