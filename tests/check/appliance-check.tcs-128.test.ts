import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { kev } from "../../src/ingest/kev";
import { defaultRegistry } from "../../src/ingest/registry";
import doc from "../fixtures/vendor-fortinet/fg-ir-26-267.json";
import kevFeed from "../fixtures/kev/feed.json";
import { createKevFake, FAKE_KEV_URL } from "../ingest/enrich-fake.tcs-7";
import { ctx, fakeFetch, newSource, withFreshCves } from "../ingest/vendor-fake.tcs-128";

// TCS-128 T8: a FortiOS advisory from the real Fortinet CSAF fixture, marked
// exploited by a KEV pass, answers POST /v1/check through the production entry.
let refused = 0;
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

interface Answer {
  affected: { dependency: { name: string; version: string }; cve_ids: string[]; exploited: boolean; fixed_in: string | null }[];
  skipped: { dependency?: { name: string }; reason: string }[];
}

async function check(ip: string, deps: unknown[]): Promise<Answer> {
  const res = await exports.default.fetch("https://tocsin.test/v1/check", {
    method: "POST",
    headers: { "CF-Connecting-IP": ip, "Content-Type": "application/json" },
    body: JSON.stringify({ dependencies: deps }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Answer;
}

const INDEX = "https://fortinet.fake/ir.xml";
const DOC = "https://fortinet.fake/csaf_e2e_fg-ir-26-267.json";
let cve = "";

beforeAll(async () => {
  const fresh = withFreshCves(doc, ["CVE-2026-126253"]);
  cve = fresh.map["CVE-2026-126253"];
  const rss = `<?xml version='1.0'?><rss><channel><item><title>t</title><csaf:link>${DOC}</csaf:link><pubDate>Tue, 15 Dec 2026 10:00:00 +0000</pubDate></item></channel></rss>`;
  const fake = fakeFetch({ [INDEX]: rss, [DOC]: JSON.stringify(fresh.body) });
  const cfg = { index_url: INDEX, cursor: "2026-12-15T00:00:00.000Z" };
  const id = await newSource("vendor-fortinet", cfg);
  const res = await defaultRegistry["vendor-fortinet"].run(ctx(id, "vendor-fortinet", cfg, fake.fetch));
  expect(res.errors).toEqual([]);
  const entry = kevFeed.vulnerabilities[1];
  const kevFake = createKevFake({ body: { ...kevFeed, count: 1, vulnerabilities: [{ ...entry, cveID: cve }] } });
  await kev.run({ env, source: { id: "kev", kind: "kev", config: { feed_url: FAKE_KEV_URL } }, now: () => new Date("2026-12-15T12:00:00Z"), fetch: kevFake.fetch });
  expect(kevFake.calls).toEqual([FAKE_KEV_URL]);
});

describe("POST /v1/check for appliances (TCS-128)", () => {
  it("FortiOS at an affected version returns the KEV-listed advisory with exploited:true and fixed_in", async () => {
    const body = await check("192.0.2.128", [{ ecosystem: "product", name: "FortiOS", version: "7.4.5" }]);
    const hit = body.affected.find((a) => a.cve_ids.includes(cve));
    expect(hit?.exploited).toBe(true);
    expect(hit?.fixed_in).toBe("7.4.13");
  });

  it("FortiOS at a fixed version is not affected by it", async () => {
    const body = await check("192.0.2.129", [{ ecosystem: "product", name: "FortiOS", version: "7.4.13" }]);
    expect(body.affected.some((a) => a.cve_ids.includes(cve))).toBe(false);
  });

  it("an unparseable version is skipped invalid_version, never clean", async () => {
    const body = await check("192.0.2.130", [{ ecosystem: "product", name: "FortiOS", version: "7.4.x" }]);
    expect(body.affected).toEqual([]);
    expect(body.skipped.map((s) => s.reason)).toContain("invalid_version");
  });

  it("FortiWeb, Prisma Access and Cloud NGFW are unknown_product", async () => {
    const body = await check("192.0.2.131", ["FortiWeb", "Prisma Access", "Cloud NGFW"].map((name) => ({ ecosystem: "product", name, version: "7.4.5" })));
    expect(body.skipped.filter((s) => s.reason === "unknown_product")).toHaveLength(3);
  });

  it("every one of the 7 appliance names resolves (no unknown_product)", async () => {
    const names = ["FortiOS", "FortiManager", "FortiProxy", "Cisco IOS XE", "Cisco ASA", "PAN-OS", "GlobalProtect"];
    const body = await check("192.0.2.132", names.map((name) => ({ ecosystem: "product", name, version: name.includes("Cisco") ? "17.9.4a" : "7.4.5" })));
    expect(body.skipped.filter((s) => s.reason === "unknown_product")).toEqual([]);
  });
});
