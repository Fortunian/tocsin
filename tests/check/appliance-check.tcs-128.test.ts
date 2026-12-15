// TCS-128 T8: FortiOS end to end. The production Fortinet ingester stores the
// fixture advisory, the KEV pass flags it, and POST /v1/check returns it.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { kev } from "../../src/ingest/kev";
import type { IngestContext } from "../../src/ingest/types";
import { vendorFortinet } from "../../src/ingest/vendor-fortinet";
import kevFeed from "../fixtures/kev/feed.json";
import fixture from "../fixtures/vendor-fortinet/fg-ir-24-015.json";
import { advisoriesFor, feedFor, run } from "../ingest/csaf-harness.tcs-128";
import { createKevFake, FAKE_KEV_URL } from "../ingest/enrich-fake.tcs-7";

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

type CheckOut = {
  affected: { advisory_id: string; cve_ids: string[]; exploited: boolean; fixed_in: string | null }[];
  skipped: { dependency: { name: string }; reason: string }[];
};

async function check(name: string, version: string, ip: string): Promise<CheckOut> {
  const res = await exports.default.fetch("https://tocsin.test/v1/check", {
    method: "POST",
    headers: { "CF-Connecting-IP": ip, "Content-Type": "application/json" },
    body: JSON.stringify({ dependencies: [{ ecosystem: "product", name, version }] }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as CheckOut;
}

describe("POST /v1/check for a FortiOS appliance (TCS-128)", () => {
  it("returns the Fortinet advisory with exploited:true and fixed_in after the KEV pass", async () => {
    const { feed, cve } = feedFor(fixture);
    const r = await run(vendorFortinet, feed);
    expect(r.errors).toEqual([]);
    const [doc] = await advisoriesFor(cve);
    expect(doc.component).toBe("fortinet:fortios");

    await env.CURSORS.delete("kev:entries");
    await env.CURSORS.delete("kev:sweep");
    const entry = kevFeed.vulnerabilities[0];
    const ctx: IngestContext = {
      env,
      source: { id: "kev", kind: "kev", config: { feed_url: FAKE_KEV_URL, d1_retry_base_ms: 1 } },
      now: () => new Date("2099-06-02T00:00:00Z"),
      fetch: createKevFake({ body: { ...kevFeed, count: 1, vulnerabilities: [{ ...entry, cveID: cve }] } }).fetch,
    };
    const k = await kev.run(ctx);
    expect(k.errors).toEqual([]);

    const out = await check("FortiOS", "7.4.1", "192.0.2.128");
    const hit = out.affected.find((a) => a.cve_ids.includes(cve));
    expect(hit).toMatchObject({ advisory_id: doc.id, exploited: true, fixed_in: "7.4.3" });

    const fixedOut = await check("FortiOS", "7.4.3", "192.0.2.129");
    expect(fixedOut.affected.find((a) => a.cve_ids.includes(cve))).toBeUndefined();
  });

  it("an unparseable version is skipped invalid_version", async () => {
    const out = await check("FortiOS", "7.4.x", "192.0.2.130");
    expect(out.affected).toEqual([]);
    expect(out.skipped.map((s) => s.reason)).toEqual(["invalid_version"]);
  });

  it("products outside the catalog are unknown_product", async () => {
    for (const [name, ip] of [["FortiWeb", "192.0.2.131"], ["Prisma Access", "192.0.2.132"], ["Cloud NGFW", "192.0.2.133"]]) {
      const out = await check(name, "7.4.1", ip);
      expect(out.skipped.map((s) => s.reason)).toEqual(["unknown_product"]);
    }
  });
});
