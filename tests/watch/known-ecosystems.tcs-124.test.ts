import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { knownEcosystems, parseWatchlistBody } from "../../src/watchlists/filter";
import { call, newKey } from "../routes/keys-helpers.tcs-8";

// TCS-124 T9: the watch-list ecosystem set comes from the comparator map
// (minus the release-scoped bases) plus the settings row
// watchlists.extra_ecosystems, not from a code constant.

// The 12 names the code constant held before TCS-124.
const OLD_SET = ["npm", "PyPI", "Go", "Packagist", "crates.io", "RubyGems", "node", "php", "python", "go", "deno", "bun"];

async function create(key: string, ecosystems: string[]): Promise<Response> {
  return call("POST", "/v1/watchlists", { key, body: { name: `eco ${crypto.randomUUID()}`, ecosystems } });
}

afterEach(async () => {
  await env.DB.prepare("DELETE FROM settings WHERE key = 'watchlists.extra_ecosystems'").run();
});

describe("knownEcosystems (TCS-124)", () => {
  it("accepts Maven and rejects the release-scoped base Alpine", () => {
    const set = knownEcosystems([]);
    expect(set.has("Maven")).toBe(true);
    expect(set.has("NuGet")).toBe(true);
    expect(set.has("Alpine")).toBe(false);
    expect(set.has("Debian")).toBe(false);
    expect(parseWatchlistBody({ name: "a", ecosystems: ["Maven"] }).ok).toBe(true);
    const alpine = parseWatchlistBody({ name: "a", ecosystems: ["Alpine"] });
    expect(alpine.ok).toBe(false);
    if (!alpine.ok) expect(alpine.error).toContain('unknown value "Alpine"');
  });

  it("keeps every name of the old 12-name set", () => {
    const set = knownEcosystems([]);
    for (const e of OLD_SET) expect(set.has(e), e).toBe(true);
    expect(parseWatchlistBody({ name: "a", ecosystems: OLD_SET }).ok).toBe(true);
  });

  it("adds the extra names it is given", () => {
    expect(knownEcosystems([]).has("product")).toBe(false);
    expect(knownEcosystems(["product"]).has("product")).toBe(true);
    expect(parseWatchlistBody({ name: "a", ecosystems: ["product"] }, 2048, ["product"]).ok).toBe(true);
  });
});

describe("POST /v1/watchlists ecosystems (TCS-124)", () => {
  it("accepts Maven and rejects Alpine through the route", async () => {
    const { key } = await newKey();
    expect((await create(key, ["Maven"])).status).toBe(201);
    const res = await create(key, ["Alpine"]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('unknown value "Alpine"');
  });

  it("rejects product with no settings row", async () => {
    const { key } = await newKey();
    const res = await create(key, ["product"]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('unknown value "product"');
  });

  it("accepts product after the settings row watchlists.extra_ecosystems names it", async () => {
    await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('watchlists.extra_ecosystems','product')").run();
    const { key } = await newKey();
    const res = await create(key, ["product"]);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(((await res.json()) as { filter: { ecosystems: string[] } }).filter.ecosystems).toEqual(["product"]);
  });

  it("accepts every name of the old 12-name set through the route", async () => {
    const { key } = await newKey();
    const res = await create(key, OLD_SET);
    expect(res.status, await res.clone().text()).toBe(201);
  });
});
