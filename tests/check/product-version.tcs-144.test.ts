import { describe, expect, it } from "vitest";
import { compareDotted, dottedComparator } from "../../src/check/match/dotted";
import { normalizeProductVersion } from "../../src/check/product";

// TCS-144 item 4: the strip never turns a pre-release or a snapshot into the
// release, and a<N>, b<N> and the Tomcat milestone M<N> sort before the release.

describe("normalizeProductVersion refuses a pre-release cut", () => {
  it.each(["2.4.0-0.1.rc1.el9", "1.25.0-0.rc1.fc40", "1.25.0~dev-1", "3.12.0~b1", "5.0~git20240101-1"])("%s is not read as the release", (v) => {
    const out = normalizeProductVersion(v, "dotted");
    const release = v.split(/[-~]/)[0];
    if (out !== null) expect(compareDotted(out.version, release)).toBe(-1);
  });

  it("3.12.0~b1 keeps its beta tag", () => {
    expect(normalizeProductVersion("3.12.0~b1", "dotted")).toEqual({ version: "3.12.0b1", stripped: true });
  });

  it.each([
    ["1.24.0-1ubuntu1", "1.24.0"],
    ["1.24.0-1~deb12u1", "1.24.0"],
    ["1.24.0~bpo12", "1.24.0"],
    ["8.0.36-1.el9", "8.0.36"],
  ])("%s still strips to %s", (v, out) => {
    expect(normalizeProductVersion(v, "dotted")).toEqual({ version: out, stripped: true });
  });

  it("a tilde that is not bpo, deb or ubuntu is not cut", () => {
    expect(normalizeProductVersion("1.2.0~foo1", "dotted")).toBeNull();
  });
});

describe("dotted order", () => {
  it("a<N> and b<N> sort before the release", () => {
    expect(compareDotted("1.25.0b2", "1.25.0")).toBe(-1);
    expect(compareDotted("1.25.0a1", "1.25.0")).toBe(-1);
    expect(compareDotted("1.25.0a1", "1.25.0b1")).toBe(-1);
    expect(compareDotted("1.25.0b2", "1.25.0rc1")).toBe(-1);
  });

  it("Tomcat milestones sort before the release and before alpha", () => {
    expect(compareDotted("9.0.0.M1", "9.0.0")).toBe(-1);
    expect(compareDotted("11.0.0-M1", "11.0.0")).toBe(-1);
    expect(compareDotted("9.0.0.M1", "9.0.0.M2")).toBe(-1);
    expect(compareDotted("9.0.0.M1", "9.0.0alpha1")).toBe(-1);
    expect(compareDotted("9.0.0.M27", "8.5.100")).toBe(1);
  });

  it("letter releases keep their order", () => {
    expect(compareDotted("1.1.1a", "1.1.1")).toBe(1);
    expect(compareDotted("1.1.1w", "1.1.1a")).toBe(1);
    expect(compareDotted("9.3p1", "9.3")).toBe(1);
  });

  it("13.x and 1.22.0-0 stay unreadable", () => {
    expect(dottedComparator.valid("13.x")).toBe(false);
    expect(dottedComparator.valid("1.22.0-0")).toBe(false);
  });
});
