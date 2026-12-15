import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { vendorPaloalto } from "../../src/ingest/vendor-paloalto";
import { csaf, ctx, ensureLedger, ensureProduct, fakeFetch, freshCve, ledger, newSource, rowsFor } from "./csaf-fake.tcs-128";

// TCS-128: the vendor-paloalto ingester through its production entry point (run). Synthetic
// CSAF documents (T1 live fetch refused by the egress proxy); 0 network calls.
let refused = 0;
beforeAll(async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  await ensureLedger("vendor_paloalto_docs");
  await ensureProduct("paloaltonetworks:pan-os", "panos", ["pan-os"]);
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

describe("vendor-paloalto ingester", () => {
  it("writes the catalog product only, marks the ledger ok, and a second run writes 0", async () => {
    const cve = freshCve();
    const path = `docs/${cve}.json`;
    const body = csaf({ id: `ID-${cve}`, vendor: "Palo Alto Networks", product: "PAN-OS", cve, affected: [{ pid: "A", version: ">=11.1.2 <11.1.2-h3", range: true }], fixed: [{ pid: "F", version: "11.1.2-h3" }], others: [{ product: "Not In Catalog", pid: "X", version: "1.0" }] });
    const src = await newSource("vendor-paloalto");
    const fake = fakeFetch([{ path, time: "2026-12-15T05:00:00Z", body }], "json");
    const first = await vendorPaloalto.run(ctx(src, "vendor-paloalto", fake.fetch));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(1);
    const docs = await rowsFor(cve);
    expect(docs).toHaveLength(1);
    expect(docs[0].component).toBe("paloaltonetworks:pan-os");
    expect(docs[0].sources[0]).toMatchObject({ source: src, source_id: `${cve}|paloaltonetworks:pan-os` });
    expect(docs[0].affected).toEqual([{ introduced: "11.1.2", fixed: "11.1.2-h3" }]);
    expect(docs[0].fixed_versions).toEqual(["11.1.2-h3"]);
    expect((await ledger("vendor_paloalto_docs", path))?.state).toBe("ok");

    await vendorPaloalto.run(ctx(src, "vendor-paloalto", fake.fetch));
    const fake2 = fakeFetch([{ path, time: "2026-12-15T06:00:00Z", body }], "json");
    const second = await vendorPaloalto.run(ctx(src, "vendor-paloalto", fake2.fetch));
    expect(second.upserted).toBe(0);
    expect(second.unchanged).toBe(1);
    expect(await rowsFor(cve)).toEqual(docs);
  });

  it("an unknown format is failed terminal with a warning and 0 writes; a doc with no catalog product is empty", async () => {
    const cve = freshCve();
    const src = await newSource("vendor-paloalto");
    const fake = fakeFetch([
      { path: `bad/${cve}.json`, time: "2026-12-15T05:00:00Z", body: { not: "csaf" } },
      { path: `none/${cve}.json`, time: "2026-12-15T05:00:01Z", body: csaf({ id: `N-${cve}`, vendor: "Palo Alto Networks", product: "Not In Catalog", cve, affected: [{ pid: "A", version: "1.0" }], fixed: [] }) },
    ], "json");
    const res = await vendorPaloalto.run(ctx(src, "vendor-paloalto", fake.fetch));
    expect(res.upserted).toBe(0);
    expect(res.warnings?.join("\n")).toMatch(/does not parse/);
    expect(await ledger("vendor_paloalto_docs", `bad/${cve}.json`)).toMatchObject({ state: "failed", next_check_at: null });
    expect((await ledger("vendor_paloalto_docs", `none/${cve}.json`))?.state).toBe("empty");
    expect(await rowsFor(cve)).toEqual([]);
  });

  it("a fetch error is failed with a backoff, and terminal after max_attempts", async () => {
    const cve = freshCve();
    const path = `err/${cve}.json`;
    const src = await newSource("vendor-paloalto");
    const fake = fakeFetch([{ path, time: "2026-12-15T05:00:00Z", body: null, status: 500 }], "json");
    await vendorPaloalto.run(ctx(src, "vendor-paloalto", fake.fetch, { max_attempts: 2, retry_after_s: 1 }));
    const one = await ledger("vendor_paloalto_docs", path);
    expect(one).toMatchObject({ state: "failed", attempts: 1 });
    expect(one?.next_check_at).not.toBeNull();
    await vendorPaloalto.run({ ...ctx(src, "vendor-paloalto", fake.fetch, { max_attempts: 2, retry_after_s: 1, cursor: "2026-12-15T05:00:00Z" }), now: () => new Date("2026-12-16T00:00:00Z") });
    expect(await ledger("vendor_paloalto_docs", path)).toMatchObject({ state: "failed", attempts: 2, next_check_at: null });
  });
});
