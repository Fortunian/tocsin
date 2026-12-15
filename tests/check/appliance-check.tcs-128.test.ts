// TCS-128 T8: end to end. The vendor-fortinet ingester stores a FortiOS advisory,
// the KEV pass flags its CVE, and POST /v1/check returns it with exploited: true.
// Synthetic CSAF document (T1 live fetch refused by the egress proxy); 0 network calls.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KEV_ENTRIES_KEY, KEV_SWEEP_KEY, kev } from "../../src/ingest/kev";
import { vendorFortinet } from "../../src/ingest/vendor-fortinet";
import kevFeed from "../fixtures/kev/feed.json";
import { csaf, ctx, ensureLedger, fakeFetch, freshCve, newSource, rowsFor } from "../ingest/csaf-fake.tcs-128";
import { createKevFake, FAKE_KEV_URL } from "../ingest/enrich-fake.tcs-7";

let refused = 0;
const cve = freshCve();
let advisoryId = "";

beforeAll(async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  await ensureLedger("vendor_fortinet_docs");
  const src = await newSource("vendor-fortinet");
  const body = csaf({ id: `FG-IR-${cve}`, vendor: "Fortinet", product: "FortiOS", cve, affected: [{ pid: "A", version: "vers:fortios/>=7.4.0|<7.4.3", range: true }], fixed: [{ pid: "F", version: "7.4.3" }] });
  const res = await vendorFortinet.run(ctx(src, "vendor-fortinet", fakeFetch([{ path: `docs/${cve}.json`, time: "2026-12-15T05:00:00Z", body }], "rss").fetch));
  expect(res.upserted).toBe(1);
  const rows = await rowsFor(cve);
  expect(rows).toHaveLength(1);
  advisoryId = rows[0].id;

  await env.CURSORS.delete(KEV_ENTRIES_KEY);
  await env.CURSORS.delete(KEV_SWEEP_KEY);
  const entry = kevFeed.vulnerabilities[1];
  const feed = { ...kevFeed, count: 1, vulnerabilities: [{ ...entry, cveID: cve, vendorProject: "Fortinet", product: "FortiOS" }] };
  await kev.run({ env, source: { id: "kev", kind: "kev", config: { feed_url: FAKE_KEV_URL, d1_retry_base_ms: 1 } }, now: () => new Date("2026-12-15T10:00:00Z"), fetch: createKevFake({ body: feed }).fetch });
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

async function check(ip: string, dependencies: unknown[]) {
  const res = await exports.default.fetch("https://tocsin.test/v1/check", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ dependencies }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    checked: number;
    affected: { advisory_id: string; fixed_in: string | null; exploited: boolean; cve_ids: string[] }[];
    skipped: { reason: string; dependency?: { name: string } }[];
  };
}

describe("POST /v1/check for a vendor appliance (TCS-128 T8)", () => {
  it("returns the KEV-listed FortiOS advisory with exploited true and the fixed version", async () => {
    const r = await check("192.0.2.180", [{ ecosystem: "product", name: "FortiOS", version: "7.4.2" }]);
    expect(r.checked).toBe(1);
    const hit = r.affected.find((a) => a.advisory_id === advisoryId);
    expect(hit).toMatchObject({ exploited: true, fixed_in: "7.4.3" });
    expect(hit?.cve_ids).toContain(cve);
  });

  it("does not return it for the fixed version", async () => {
    const r = await check("192.0.2.181", [{ ecosystem: "product", name: "FortiOS", version: "7.4.3" }]);
    expect(r.affected.find((a) => a.advisory_id === advisoryId)).toBeUndefined();
  });

  it("skips a version the fortios comparator cannot read as invalid_version", async () => {
    const r = await check("192.0.2.182", [{ ecosystem: "product", name: "FortiOS", version: "7.4.x" }]);
    expect(r.affected.find((a) => a.advisory_id === advisoryId)).toBeUndefined();
    expect(r.skipped.map((s) => s.reason)).toContain("invalid_version");
  });

  it("answers products outside the catalog as unknown_product", async () => {
    const r = await check("192.0.2.183", [
      { ecosystem: "product", name: "FortiWeb", version: "7.4.2" },
      { ecosystem: "product", name: "Prisma Access", version: "1.0" },
      { ecosystem: "product", name: "Cloud NGFW", version: "1.0" },
    ]);
    expect(r.checked).toBe(0);
    expect(r.skipped.map((s) => [s.reason, s.dependency?.name])).toEqual([
      ["unknown_product", "FortiWeb"],
      ["unknown_product", "Prisma Access"],
      ["unknown_product", "Cloud NGFW"],
    ]);
  });
});
