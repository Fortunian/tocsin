import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { vendorFortinet } from "../../src/ingest/vendor-fortinet";
import { INDEX, csaf, ctx, ensureLedger, ensureProduct, fakeFetch, freshCve, ledger, newSource, rowsFor } from "./csaf-fake.tcs-128";

// TCS-128: the vendor-fortinet ingester through its production entry point (run). Synthetic
// CSAF documents (T1 live fetch refused by the egress proxy); 0 network calls.
let refused = 0;
beforeAll(async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  await ensureLedger("vendor_fortinet_docs");
  await ensureProduct("fortinet:fortios", "fortios", ["fortios"]);
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

describe("vendor-fortinet ingester", () => {
  it("writes the catalog product only, marks the ledger ok, and a second run writes 0", async () => {
    const cve = freshCve();
    const path = `docs/${cve}.json`;
    const body = csaf({ id: `ID-${cve}`, vendor: "Fortinet", product: "FortiOS", cve, affected: [{ pid: "A", version: "vers:fortios/>=7.4.0|<7.4.3", range: true }], fixed: [{ pid: "F", version: "7.4.3" }], others: [{ product: "Not In Catalog", pid: "X", version: "1.0" }] });
    const src = await newSource("vendor-fortinet");
    const fake = fakeFetch([{ path, time: "2026-12-15T05:00:00Z", body }], "rss");
    const first = await vendorFortinet.run(ctx(src, "vendor-fortinet", fake.fetch));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(1);
    const docs = await rowsFor(cve);
    expect(docs).toHaveLength(1);
    expect(docs[0].component).toBe("fortinet:fortios");
    expect(docs[0].sources[0]).toMatchObject({ source: src, source_id: `${cve}|fortinet:fortios` });
    expect(docs[0].affected).toEqual([{ introduced: "7.4.0", fixed: "7.4.3" }]);
    expect(docs[0].fixed_versions).toEqual(["7.4.3"]);
    expect((await ledger("vendor_fortinet_docs", new URL(path, INDEX).href))?.state).toBe("ok");

    await vendorFortinet.run(ctx(src, "vendor-fortinet", fake.fetch));
    const fake2 = fakeFetch([{ path, time: "2026-12-15T06:00:00Z", body }], "rss");
    const second = await vendorFortinet.run(ctx(src, "vendor-fortinet", fake2.fetch));
    expect(second.upserted).toBe(0);
    expect(second.unchanged).toBe(1);
    expect(await rowsFor(cve)).toEqual(docs);
  });

  it("an unknown format is failed terminal with a warning and 0 writes; a doc with no catalog product is empty", async () => {
    const cve = freshCve();
    const src = await newSource("vendor-fortinet");
    const fake = fakeFetch([
      { path: `bad/${cve}.json`, time: "2026-12-15T05:00:00Z", body: { not: "csaf" } },
      { path: `none/${cve}.json`, time: "2026-12-15T05:00:01Z", body: csaf({ id: `N-${cve}`, vendor: "Fortinet", product: "Not In Catalog", cve, affected: [{ pid: "A", version: "1.0" }], fixed: [] }) },
    ], "rss");
    const res = await vendorFortinet.run(ctx(src, "vendor-fortinet", fake.fetch));
    expect(res.upserted).toBe(0);
    expect(res.warnings?.join("\n")).toMatch(/does not parse/);
    expect(await ledger("vendor_fortinet_docs", new URL(`bad/${cve}.json`, INDEX).href)).toMatchObject({ state: "failed", next_check_at: null });
    expect((await ledger("vendor_fortinet_docs", new URL(`none/${cve}.json`, INDEX).href))?.state).toBe("empty");
    expect(await rowsFor(cve)).toEqual([]);
  });

  it("a fetch error is failed with a backoff, and terminal after max_attempts", async () => {
    const cve = freshCve();
    const path = `err/${cve}.json`;
    const src = await newSource("vendor-fortinet");
    const fake = fakeFetch([{ path, time: "2026-12-15T05:00:00Z", body: null, status: 500 }], "rss");
    await vendorFortinet.run(ctx(src, "vendor-fortinet", fake.fetch, { max_attempts: 2, retry_after_s: 1 }));
    const one = await ledger("vendor_fortinet_docs", new URL(path, INDEX).href);
    expect(one).toMatchObject({ state: "failed", attempts: 1 });
    expect(one?.next_check_at).not.toBeNull();
    await vendorFortinet.run({ ...ctx(src, "vendor-fortinet", fake.fetch, { max_attempts: 2, retry_after_s: 1, cursor: "2026-12-15T05:00:00Z" }), now: () => new Date("2026-12-16T00:00:00Z") });
    expect(await ledger("vendor_fortinet_docs", new URL(path, INDEX).href)).toMatchObject({ state: "failed", attempts: 2, next_check_at: null });
  });
});
