import { describe, expect, it } from "vitest";
import { comparatorEcosystems } from "../../src/check/match/index";
import { KNOWN_ECOSYSTEMS, parseWatchlistBody } from "../../src/watchlists/filter";

describe("TCS-124 KNOWN_ECOSYSTEMS derives from COMPARATORS", () => {
  it("holds every comparator ecosystem and product, not the comparator name dotted", () => {
    for (const e of comparatorEcosystems()) expect(KNOWN_ECOSYSTEMS.has(e)).toBe(true);
    expect(KNOWN_ECOSYSTEMS.has("Maven")).toBe(true);
    expect(KNOWN_ECOSYSTEMS.has("product")).toBe(true);
    expect(KNOWN_ECOSYSTEMS.has("dotted")).toBe(false);
  });
  it("keeps the earlier set as the fallback", () => {
    for (const e of ["npm", "PyPI", "node", "php", "python", "go", "deno", "bun"]) expect(KNOWN_ECOSYSTEMS.has(e)).toBe(true);
  });
  it("a watch list accepts Maven and product and refuses an unknown name", () => {
    const ok = parseWatchlistBody({ name: "w", ecosystems: ["Maven", "product"] });
    expect(ok.ok).toBe(true);
    const bad = parseWatchlistBody({ name: "w", ecosystems: ["NoSuchEco"] });
    expect(bad).toMatchObject({ ok: false });
  });
});
