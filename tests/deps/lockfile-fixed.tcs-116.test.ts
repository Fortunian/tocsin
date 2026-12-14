import { describe, expect, it } from "vitest";
import lockfile from "../../package-lock.json";

// TCS-116: the dogfood check (.github/workflows/tocsin.yml) runs Tocsin on this
// repo's own package-lock.json. These floors are the fixed versions of the
// advisories it reported on 2026-12-11. Every copy counts, nested ones too
// (node_modules/<parent>/node_modules/<name>).

const FLOORS: Record<string, string> = { hono: "4.13.16", "cross-spawn": "7.1.1", ws: "8.23.0" };

function cmp(a: string, b: string): number {
  const pa = a.split(/[.-]/).slice(0, 3).map(Number);
  const pb = b.split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function copiesOf(name: string): { key: string; version: string }[] {
  const packages = (lockfile as unknown as { packages: Record<string, { version?: string }> }).packages;
  return Object.entries(packages)
    .filter(([key]) => key.endsWith(`node_modules/${name}`))
    .map(([key, v]) => ({ key, version: v.version ?? "" }));
}

describe("package-lock.json holds the fixed versions (TCS-116)", () => {
  for (const [name, floor] of Object.entries(FLOORS)) {
    it(`every ${name} copy is >= ${floor}`, () => {
      const copies = copiesOf(name);
      expect(copies.length, `no ${name} in package-lock.json`).toBeGreaterThan(0);
      const below = copies.filter((c) => cmp(c.version, floor) < 0).map((c) => `${c.key}@${c.version}`);
      expect(below).toEqual([]);
    });
  }

  it("the floor compare reads a nested key and a lower version", () => {
    expect("node_modules/miniflare/node_modules/ws".endsWith("node_modules/ws")).toBe(true);
    expect(cmp("8.21.0", "8.23.0")).toBeLessThan(0);
    expect(cmp("4.13.24", "4.13.16")).toBeGreaterThan(0);
    expect(cmp("7.1.1", "7.1.1")).toBe(0);
  });
});
