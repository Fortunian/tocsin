import { describe, expect, it } from "vitest";
import { COMPARATOR_ECOSYSTEMS } from "../../src/check/match";
import { KNOWN_ECOSYSTEMS, knownEcosystems, parseWatchlistBody } from "../../src/watchlists/filter";

describe("KNOWN_ECOSYSTEMS (TCS-124)", () => {
  it("keeps the old set as fallback", () => {
    for (const e of ["npm", "PyPI", "Go", "Alpine", "Debian", "node", "php", "python", "go", "deno", "bun"]) expect(KNOWN_ECOSYSTEMS.has(e)).toBe(true);
  });
  it("derives from COMPARATORS and adds product, not the dotted comparator name", () => {
    for (const e of COMPARATOR_ECOSYSTEMS) expect(KNOWN_ECOSYSTEMS.has(e)).toBe(true);
    expect(KNOWN_ECOSYSTEMS.has("product")).toBe(true);
    expect(KNOWN_ECOSYSTEMS.has("dotted")).toBe(false);
  });
  it("adds DB-driven names", () => {
    expect(knownEcosystems(["appliance"]).has("appliance")).toBe(true);
    expect(KNOWN_ECOSYSTEMS.has("appliance")).toBe(false);
  });
  it("POST /v1/watchlists body parser accepts ecosystems [product]", () => {
    const r = parseWatchlistBody({ name: "p", ecosystems: ["product"], delivery: "rss" }) as { ok: boolean; error?: string };
    expect(r.error ?? "").not.toMatch(/unknown value/);
  });
});
