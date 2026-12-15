import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultRegistry } from "../../src/ingest/registry";
import { LEDGER_TABLES } from "../../src/ingest/ledgers";
import { readFortinetIndex, vendorFortinet } from "../../src/ingest/vendor-fortinet";
import doc from "../fixtures/vendor-fortinet/fg-ir-26-267.json";
import rss from "../fixtures/vendor-fortinet/ir.xml?raw";
import { advisoryCursor, ctx, fakeFetch, ledgerRow, newSource, rowsFor, withFreshCves } from "./vendor-fake.tcs-128";

// TCS-128: the vendor-fortinet ingester through the production registry entry.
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

const INDEX = "https://fortinet.fake/ir.xml";
const TABLE = "vendor_fortinet_docs";
let n = 900;

function item(id: string, url: string, date: string): string {
  return `<item><title>t</title><csaf:link>${url}</csaf:link><pubDate>${date}</pubDate></item>`;
}

function feed(items: string[]): string {
  return `<?xml version='1.0'?><rss><channel>${items.join("")}</channel></rss>`;
}

function docId(): { id: string; url: string } {
  n += 1;
  return { id: `FG-IR-26-${n}`, url: `https://fortinet.fake/csaf_x_fg-ir-26-${n}.json` };
}

const ingester = () => defaultRegistry["vendor-fortinet"];

describe("vendor-fortinet ingester", () => {
  it("is registered in defaultRegistry and LEDGER_TABLES", () => {
    expect(defaultRegistry["vendor-fortinet"]).toBe(vendorFortinet);
    expect(LEDGER_TABLES["vendor-fortinet"]).toBe(TABLE);
  });

  it("reads the real RSS index: one entry per item with a CSAF link", () => {
    const entries = readFortinetIndex(rss);
    expect(entries.length).toBe(50);
    const e = entries.find((x) => x.doc_id === "FG-IR-26-267");
    expect(e?.url).toBe("https://filestore.fortinet.com/fortiguard/psirt/csaf_authentication-bypass-by-primary-weakness_fg-ir-26-267.json");
    expect(e?.updated_at).toBe("2026-11-10T07:00:00.000Z");
  });

  it("writes the FortiOS row with the vendor's affected ranges and fixed versions, skips FortiSASE, and a second run writes 0", async () => {
    const d = docId();
    const { body, map } = withFreshCves(doc, ["CVE-2026-126253"]);
    const cve = map["CVE-2026-126253"];
    const fake = fakeFetch({ [INDEX]: feed([item(d.id, d.url, "Tue, 15 Dec 2026 10:00:00 +0000")]), [d.url]: JSON.stringify(body) });
    const cfg = { index_url: INDEX, cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-fortinet", cfg);
    const first = await ingester().run(ctx(id, "vendor-fortinet", cfg, fake.fetch));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(1);
    const docs = await rowsFor(cve);
    expect(docs.map((x) => x.component)).toEqual(["fortinet:fortios"]);
    const [row] = docs;
    expect(row.ecosystem).toBe("product");
    expect(row.sources[0].source_id).toBe(`${cve}|fortinet:fortios`);
    expect(row.affected).toEqual([
      { introduced: "8.0.0", last_affected: "8.0.1" },
      { introduced: "7.6.0", last_affected: "7.6.7" },
      { introduced: "7.4.0", last_affected: "7.4.12" },
      { introduced: "7.2.0", last_affected: "7.2.13" },
    ]);
    expect(row.fixed_versions).toEqual(["7.2.14", "7.4.13", "7.6.8", "8.0.2"]);
    expect(row.severity).toEqual({ score: 9.3, label: "critical" });
    expect((await ledgerRow(TABLE, d.id))?.state).toBe("ok");

    const before = await advisoryCursor();
    const second = await ingester().run(ctx(id, "vendor-fortinet", cfg, fake.fetch));
    expect(second.errors).toEqual([]);
    expect(second.upserted).toBe(0);
    expect(second.fetched).toBe(0);
    expect(await advisoryCursor()).toBe(before);
    expect(await rowsFor(cve)).toEqual(docs);
  });

  it("an unknown document format records a warning, a terminal failed ledger row and 0 advisory writes", async () => {
    const d = docId();
    const fake = fakeFetch({ [INDEX]: feed([item(d.id, d.url, "Tue, 15 Dec 2026 10:00:00 +0000")]), [d.url]: JSON.stringify({ foo: 1 }) });
    const cfg = { index_url: INDEX, cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-fortinet", cfg);
    const before = await advisoryCursor();
    const res = await ingester().run(ctx(id, "vendor-fortinet", cfg, fake.fetch));
    expect(res.upserted).toBe(0);
    expect(res.warnings?.join(" ")).toContain(d.id);
    expect(await advisoryCursor()).toBe(before);
    expect(await ledgerRow(TABLE, d.id)).toEqual({ state: "failed", attempts: 1, next_check_at: null });
  });

  it("a document with only non-catalog products is empty, with 0 writes", async () => {
    const d = docId();
    const only = JSON.parse(JSON.stringify(doc).split("FortiOS").join("FortiWeb"));
    const fake = fakeFetch({ [INDEX]: feed([item(d.id, d.url, "Tue, 15 Dec 2026 10:00:00 +0000")]), [d.url]: JSON.stringify(only) });
    const cfg = { index_url: INDEX, cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-fortinet", cfg);
    const before = await advisoryCursor();
    const res = await ingester().run(ctx(id, "vendor-fortinet", cfg, fake.fetch));
    expect(res.upserted).toBe(0);
    expect(await advisoryCursor()).toBe(before);
    expect((await ledgerRow(TABLE, d.id))?.state).toBe("empty");
  });

  it("a fetch error is failed with a backoff, and is not fetched again before it is due", async () => {
    const d = docId();
    const fake = fakeFetch({ [INDEX]: feed([item(d.id, d.url, "Tue, 15 Dec 2026 10:00:00 +0000")]) });
    const cfg = { index_url: INDEX, cursor: "2026-12-15T00:00:00.000Z", retry_after_s: 3600 };
    const id = await newSource("vendor-fortinet", cfg);
    const res = await ingester().run(ctx(id, "vendor-fortinet", cfg, fake.fetch));
    expect(res.errors.join(" ")).toContain("HTTP 404");
    expect(await ledgerRow(TABLE, d.id)).toEqual({ state: "failed", attempts: 1, next_check_at: "2026-12-15T13:00:00.000Z" });
    fake.calls.length = 0;
    await ingester().run(ctx(id, "vendor-fortinet", cfg, fake.fetch, "2026-12-15T12:30:00Z"));
    expect(fake.calls).not.toContain(d.url);
  });
});
