import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/cli.js";
import { PROBES, renderStackYaml } from "../../packages/cli/src/stack.js";
import { ALL_RUNTIMES_ABSENT, fakeIo, json, type FakeIo, type FetchCall } from "./helpers.tcs-13.js";

// TCS-138: coverage for the `product` namespace is per product. The CLI keeps
// one coverage entry per product (ecosystem + product), names the product on
// the Coverage line, and a product with no imported history and 0 affected is
// exit 3, never exit 0. Fake io and fake API answers: 0 real network calls.
const FIXTURE = new URL("../fixtures/cli/package-lock.json", import.meta.url);

const NGINX_PARTIAL = { ecosystem: "product", product: "f5:nginx", since: "2026-12-15T03:26:44.333Z", complete: false };
const PG_DONE = { ecosystem: "product", product: "postgresql:postgresql", since: "1999-01-01T00:00:00Z", complete: true };
const NPM_DONE = { ecosystem: "npm", since: "2016-01-05T00:00:00Z", complete: true };
const NGINX_SKIP = { dependency: { ecosystem: "product", name: "f5:nginx", version: "1.20.0" }, reason: "partial_coverage", since: NGINX_PARTIAL.since };

let io: FakeIo | undefined;
afterEach(async () => {
  await io?.cleanup();
  io = undefined;
});

async function checkWith(argv: string[], answer: unknown): Promise<FakeIo> {
  io = await fakeIo(["check", ...argv]);
  for (const [k, v] of ALL_RUNTIMES_ABSENT) io.commands.set(k, v);
  await copyFile(FIXTURE, join(io.cwd, "package-lock.json"));
  io.routes.push((c: FetchCall) => (c.method === "POST" && c.url.pathname === "/v1/check" ? json(answer) : undefined));
  return io;
}

describe("tocsin check: product coverage (TCS-138)", () => {
  it("a product with no history and 0 affected: exit 3, and the Coverage line names the product as partial", async () => {
    const fio = await checkWith([], { checked: 3, affected: [], skipped: [NGINX_SKIP], feed_cursor: 7, coverage: [NPM_DONE, NGINX_PARTIAL] });
    expect(await main(fio)).toBe(3);
    const out = fio.text().out;
    expect(out).toContain("product f5:nginx partial (since 2026-12-15)");
    expect(out).toContain("npm since 2016-01-05");
    expect(out).not.toMatch(/^No known advisory affects/m);
  });

  it("2 products, one complete and one not, stay 2 coverage entries in --json output", async () => {
    const fio = await checkWith(["--json"], { checked: 3, affected: [], skipped: [NGINX_SKIP], feed_cursor: 7, coverage: [NPM_DONE, PG_DONE, NGINX_PARTIAL] });
    expect(await main(fio)).toBe(3);
    const body = JSON.parse(fio.text().out.trim()) as { coverage: { ecosystem: string; product?: string; complete: boolean }[] };
    const products = body.coverage.filter((c) => c.ecosystem === "product");
    expect(products).toEqual([
      { ecosystem: "product", product: "f5:nginx", since: NGINX_PARTIAL.since, complete: false },
      { ecosystem: "product", product: "postgresql:postgresql", since: PG_DONE.since, complete: true },
    ]);
  });

  it("the line names each product: a complete one with its since day", async () => {
    const fio = await checkWith([], { checked: 3, affected: [], skipped: [], feed_cursor: 7, coverage: [NPM_DONE, PG_DONE] });
    expect(await main(fio)).toBe(0);
    expect(fio.text().out).toContain("Coverage: npm since 2016-01-05, product postgresql:postgresql since 1999-01-01");
  });
});

describe("tocsin stack check: product coverage (TCS-138)", () => {
  it("a partial_coverage skip with 0 affected: exit 3, never printed as clean", async () => {
    io = await fakeIo(["stack", "check"], { TOCSIN_BASE_URL: "https://api-fixture.tocsin.test", TOCSIN_API_KEY: "tcs_fixture_key" });
    for (const p of PROBES) io.commands.set([p.command, ...p.args].join(" "), "ENOENT");
    await writeFile(join(io.cwd, "tocsin.stack.yml"), renderStackYaml({ items: [{ product: "nginx", version: "1.20.0" }] }));
    io.routes.push((c: FetchCall) =>
      c.method === "POST" && c.url.pathname === "/v1/check" ? json({ checked: 1, affected: [], skipped: [NGINX_SKIP], feed_cursor: 7, coverage: [NGINX_PARTIAL] }) : undefined,
    );
    expect(await main(io)).toBe(3);
    expect(io.text().out).not.toMatch(/no known advisory/i);
    expect(io.text().out + io.text().err).toContain("f5:nginx");
  });
});
