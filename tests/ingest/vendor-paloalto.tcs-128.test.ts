import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultRegistry } from "../../src/ingest/registry";
import { LEDGER_TABLES } from "../../src/ingest/ledgers";
import { readPaloaltoIndex, vendorPaloalto } from "../../src/ingest/vendor-paloalto";
import doc from "../fixtures/vendor-paloalto/cve-2024-3400.json";
import index from "../fixtures/vendor-paloalto/index.json?raw";
import { advisoryCursor, ctx, fakeFetch, ledgerRow, newSource, nextCve, rowsFor } from "./vendor-fake.tcs-128";

// TCS-128: the vendor-paloalto ingester through the production registry entry.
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

const BASE = "https://paloalto.fake/csaf/";
const INDEX = "https://paloalto.fake/json/";
const TABLE = "vendor_paloalto_docs";

const ingester = () => defaultRegistry["vendor-paloalto"];
const cfgFor = () => ({ index_url: INDEX, doc_url_base: BASE, cursor: "2026-12-15T00:00:00.000Z" });

// The real document under a fresh CVE id, which is also its PSIRT advisory id.
function fresh(src: unknown = doc): { id: string; body: string } {
  const id = nextCve();
  return { id, body: JSON.stringify(src).split("CVE-2024-3400").join(id) };
}

const list = (id: string) => JSON.stringify([{ ID: id, updated: "2026-12-15T10:00:00.000Z" }]);

describe("vendor-paloalto ingester", () => {
  it("is registered in defaultRegistry and LEDGER_TABLES", () => {
    expect(defaultRegistry["vendor-paloalto"]).toBe(vendorPaloalto);
    expect(LEDGER_TABLES["vendor-paloalto"]).toBe(TABLE);
  });

  it("reads the real JSON list: one entry per advisory id", () => {
    expect(readPaloaltoIndex(index, "https://security.paloaltonetworks.com/csaf/")).toEqual([
      { doc_id: "CVE-2026-0343", url: "https://security.paloaltonetworks.com/csaf/CVE-2026-0343", updated_at: "2026-12-14T04:45:00.000Z" },
      { doc_id: "CVE-2026-0342", url: "https://security.paloaltonetworks.com/csaf/CVE-2026-0342", updated_at: "2026-12-14T04:45:00.000Z" },
      { doc_id: "CVE-2026-0341", url: "https://security.paloaltonetworks.com/csaf/CVE-2026-0341", updated_at: "2026-12-09T22:20:00.000Z" },
    ]);
  });

  it("writes the PAN-OS row with hotfix ranges and fixed versions, skips Cloud NGFW and Prisma Access, and a second run writes 0", async () => {
    const d = fresh();
    const fake = fakeFetch({ [INDEX]: list(d.id), [`${BASE}${d.id}`]: d.body });
    const cfg = cfgFor();
    const id = await newSource("vendor-paloalto", cfg);
    const first = await ingester().run(ctx(id, "vendor-paloalto", cfg, fake.fetch));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(1);
    const docs = await rowsFor(d.id);
    expect(docs.map((x) => x.component)).toEqual(["paloaltonetworks:pan-os"]);
    const [row] = docs;
    expect(row.sources[0].source_id).toBe(`${d.id}|paloaltonetworks:pan-os`);
    expect(row.affected.slice(0, 2)).toEqual([
      { introduced: "10.2.0", fixed: "10.2.0-h3" },
      { introduced: "10.2.1", fixed: "10.2.1-h2" },
    ]);
    expect(row.affected).toContainEqual({ introduced: "11.1.0", fixed: "11.1.0-h3" });
    expect(row.fixed_versions.length).toBe(18);
    expect(row.fixed_versions.slice(0, 3)).toEqual(["10.2.0-h3", "10.2.1-h2", "10.2.2-h5"]);
    expect(row.fixed_versions).toContain("11.1.2-h3");
    expect((await ledgerRow(TABLE, d.id))?.state).toBe("ok");

    const before = await advisoryCursor();
    const second = await ingester().run(ctx(id, "vendor-paloalto", cfg, fake.fetch));
    expect(second.upserted).toBe(0);
    expect(second.fetched).toBe(0);
    expect(await advisoryCursor()).toBe(before);
  });

  it("an unknown document format records a warning, a terminal failed ledger row and 0 advisory writes", async () => {
    const id0 = nextCve();
    const fake = fakeFetch({ [INDEX]: list(id0), [`${BASE}${id0}`]: JSON.stringify({ foo: 1 }) });
    const cfg = cfgFor();
    const id = await newSource("vendor-paloalto", cfg);
    const before = await advisoryCursor();
    const res = await ingester().run(ctx(id, "vendor-paloalto", cfg, fake.fetch));
    expect(res.upserted).toBe(0);
    expect(res.warnings?.join(" ")).toContain(id0);
    expect(await advisoryCursor()).toBe(before);
    expect(await ledgerRow(TABLE, id0)).toEqual({ state: "failed", attempts: 1, next_check_at: null });
  });

  it("a document with only non-catalog products is empty, with 0 writes", async () => {
    const d = fresh(JSON.parse(JSON.stringify(doc).split("PAN-OS").join("Prisma Browser")));
    const fake = fakeFetch({ [INDEX]: list(d.id), [`${BASE}${d.id}`]: d.body });
    const cfg = cfgFor();
    const id = await newSource("vendor-paloalto", cfg);
    const before = await advisoryCursor();
    await ingester().run(ctx(id, "vendor-paloalto", cfg, fake.fetch));
    expect(await advisoryCursor()).toBe(before);
    expect((await ledgerRow(TABLE, d.id))?.state).toBe("empty");
  });
});
