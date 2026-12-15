import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/cli.js";
import { exitFor, renderStackYaml, type Stack } from "../../packages/cli/src/stack.js";
import { fakeIo, json, type FakeIo } from "./helpers.tcs-13";

// TCS-144 item 6: tocsin stack check | watch exit 1 when affected, 3 when an
// item could not be judged, and 0 with a "review by hand" list when the only
// skips are check_advisory. Through main(); 0 network calls.

let io: FakeIo | undefined;
afterEach(async () => {
  await io?.cleanup();
  io = undefined;
});

const skip = (reason: string) => ({ dependency: { ecosystem: "product", name: "f5:nginx", version: "1.25.3" }, reason });
const AFFECTED = { dependency: { ecosystem: "product", name: "f5:nginx", version: "1.25.3" }, advisory_id: "tcs_X", severity: "high", action: "Upgrade nginx." };

async function check(answer: unknown, stack: Stack = { items: [{ product: "nginx", version: "1.25.3" }] }): Promise<{ code: number; out: string; err: string }> {
  io = await fakeIo(["stack", "check"], { TOCSIN_BASE_URL: "https://api-fixture.tocsin.test", TOCSIN_API_KEY: "tcs_fixture_key" });
  await writeFile(join(io.cwd, "tocsin.stack.yml"), renderStackYaml(stack));
  io.routes.push((c) => (c.url.pathname === "/v1/check" ? json(answer) : undefined));
  const code = await main(io);
  return { code, ...io.text() };
}

async function watch(answer: unknown): Promise<{ code: number; out: string }> {
  io = await fakeIo(["stack", "watch", "--webhook", "https://hooks.example.test/x"], { TOCSIN_BASE_URL: "https://api-fixture.tocsin.test", TOCSIN_API_KEY: "tcs_fixture_key" });
  await writeFile(join(io.cwd, "tocsin.stack.yml"), renderStackYaml({ items: [{ product: "nginx", version: "1.25.3" }] }));
  io.routes.push((c) => {
    if (c.url.pathname === "/v1/watchlists") return json({ id: "wl_1", name: "stack", webhook_secret: "whsec_fixture" }, 201);
    if (c.url.pathname === "/v1/watchlists/wl_1/stack") return json(answer);
  });
  const code = await main(io);
  return { code, out: io.text().out };
}

describe("stack check exit codes", () => {
  it("affected is 1, also with a check_advisory skip", async () => {
    expect((await check({ checked: 1, affected: [AFFECTED], skipped: [skip("check_advisory")], feed_cursor: 1 })).code).toBe(1);
  });

  it.each(["invalid_version", "unknown_product", "partial_coverage"])("%s is 3", async (reason) => {
    expect((await check({ checked: 1, affected: [], skipped: [skip(reason)], feed_cursor: 1 })).code).toBe(3);
  });

  it("an os section that is not sent is 3", async () => {
    const r = await check({ checked: 1, affected: [], skipped: [], feed_cursor: 1 }, { items: [{ product: "nginx", version: "1.25.3" }], os: { release: "fedora:40", packages: ["openssl 3.2.1"] } } as Stack);
    expect(r.code).toBe(3);
  });

  it("only check_advisory is 0 and stdout holds the review by hand list", async () => {
    const r = await check({ checked: 1, affected: [], skipped: [skip("check_advisory")], feed_cursor: 1 });
    expect(r.code).toBe(0);
    expect(r.out).toContain("review by hand");
    expect(r.out).toContain("f5:nginx 1.25.3 (check_advisory)");
    expect(r.out).not.toMatch(/no known advisory/i);
  });
});

describe("stack watch exit codes", () => {
  const base = { watchlist_id: "wl_1", items: 1, unresolved: [], checked: 1, feed_cursor: 1 };
  it("only check_advisory is 0 with the review by hand list", async () => {
    const r = await watch({ ...base, affected: [], skipped: [skip("check_advisory")] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("review by hand");
  });
  it("invalid_version is 3", async () => {
    expect((await watch({ ...base, affected: [], skipped: [skip("invalid_version")] })).code).toBe(3);
  });
  it("affected is 1", async () => {
    expect((await watch({ ...base, affected: [AFFECTED], skipped: [] })).code).toBe(1);
  });
});

describe("exitFor", () => {
  it("orders affected, then not judged, then clean", () => {
    expect(exitFor(1, [{ reason: "invalid_version" }], true)).toBe(1);
    expect(exitFor(0, [{ reason: "check_advisory" }, { reason: "unknown_product" }], false)).toBe(3);
    expect(exitFor(0, [{ reason: "check_advisory" }], true)).toBe(3);
    expect(exitFor(0, [{ reason: "check_advisory" }, { reason: "invalid_range" }], false)).toBe(0);
    expect(exitFor(0, [], false)).toBe(0);
  });
});
