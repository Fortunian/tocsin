import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { vendorCisco } from "../../src/ingest/vendor-cisco";
import { csaf, ctx, ensureLedger, ensureProduct, fakeFetch, freshCve, ledger, newSource, rowsFor } from "./csaf-fake.tcs-128";

// TCS-128: the vendor-cisco ingester through its production entry point (run). Synthetic
// CSAF documents (T1 live fetch refused by the egress proxy); 0 network calls.
let refused = 0;
beforeAll(async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  await ensureLedger("vendor_cisco_docs");
  await ensureProduct("cisco:ios_xe", "iosxe", ["ios xe"]);
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

describe("vendor-cisco ingester", () => {
  it("writes the catalog product only, marks the ledger ok, and a second run writes 0", async () => {
    const cve = freshCve();
    const path = `docs/${cve}.json`;
    const body = csaf({ id: `ID-${cve}`, vendor: "Cisco", product: "IOS XE", cve, affected: [{ pid: "A", version: "17.9.4", range: true }], fixed: [{ pid: "F", version: "17.9.4a" }], others: [{ product: "Not In Catalog", pid: "X", version: "1.0" }] });
    const src = await newSource("vendor-cisco");
    const fake = fakeFetch([{ path, time: "2026-12-15T05:00:00Z", body }]);
    const first = await vendorCisco.run(ctx(src, "vendor-cisco", fake.fetch));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(1);
    const docs = await rowsFor(cve);
    expect(docs).toHaveLength(1);
    expect(docs[0].component).toBe("cisco:ios_xe");
    expect(docs[0].sources[0]).toMatchObject({ source: src, source_id: `${cve}|cisco:ios_xe` });
    expect(docs[0].affected).toEqual([{ introduced: "17.9.4", last_affected: "17.9.4" }]);
    expect(docs[0].fixed_versions).toEqual(["17.9.4a"]);
    expect((await ledger("vendor_cisco_docs", path))?.state).toBe("ok");

    await vendorCisco.run(ctx(src, "vendor-cisco", fake.fetch));
    const fake2 = fakeFetch([{ path, time: "2026-12-15T06:00:00Z", body }]);
    const second = await vendorCisco.run(ctx(src, "vendor-cisco", fake2.fetch));
    expect(second.upserted).toBe(0);
    expect(second.unchanged).toBe(1);
    expect(await rowsFor(cve)).toEqual(docs);
  });

  it("an unknown format is failed terminal with a warning and 0 writes; a doc with no catalog product is empty", async () => {
    const cve = freshCve();
    const src = await newSource("vendor-cisco");
    const fake = fakeFetch([
      { path: `bad/${cve}.json`, time: "2026-12-15T05:00:00Z", body: { not: "csaf" } },
      { path: `none/${cve}.json`, time: "2026-12-15T05:00:01Z", body: csaf({ id: `N-${cve}`, vendor: "Cisco", product: "Not In Catalog", cve, affected: [{ pid: "A", version: "1.0" }], fixed: [] }) },
    ]);
    const res = await vendorCisco.run(ctx(src, "vendor-cisco", fake.fetch));
    expect(res.upserted).toBe(0);
    expect(res.warnings?.join("\n")).toMatch(/does not parse/);
    expect(await ledger("vendor_cisco_docs", `bad/${cve}.json`)).toMatchObject({ state: "failed", next_check_at: null });
    expect((await ledger("vendor_cisco_docs", `none/${cve}.json`))?.state).toBe("empty");
    expect(await rowsFor(cve)).toEqual([]);
  });

  it("a fetch error is failed with a backoff, and terminal after max_attempts", async () => {
    const cve = freshCve();
    const path = `err/${cve}.json`;
    const src = await newSource("vendor-cisco");
    const fake = fakeFetch([{ path, time: "2026-12-15T05:00:00Z", body: null, status: 500 }]);
    await vendorCisco.run(ctx(src, "vendor-cisco", fake.fetch, { max_attempts: 2, retry_after_s: 1 }));
    const one = await ledger("vendor_cisco_docs", path);
    expect(one).toMatchObject({ state: "failed", attempts: 1 });
    expect(one?.next_check_at).not.toBeNull();
    await vendorCisco.run({ ...ctx(src, "vendor-cisco", fake.fetch, { max_attempts: 2, retry_after_s: 1, cursor: "2026-12-15T05:00:00Z" }), now: () => new Date("2026-12-16T00:00:00Z") });
    expect(await ledger("vendor_cisco_docs", path)).toMatchObject({ state: "failed", attempts: 2, next_check_at: null });
  });
});
