import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultRegistry } from "../../src/ingest/registry";
import { LEDGER_TABLES } from "../../src/ingest/ledgers";
import { readCiscoIndex, vendorCisco } from "../../src/ingest/vendor-cisco";
import doc from "../fixtures/vendor-cisco/cisco-sa-iosxe-webui-privesc-j22saa4z.json";
import csv from "../fixtures/vendor-cisco/changes.csv?raw";
import { advisoryCursor, ctx, fakeFetch, ledgerRow, newSource, rowsFor, withFreshCves } from "./vendor-fake.tcs-128";

// TCS-128: the vendor-cisco ingester through the production registry entry.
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

const BASE = "https://cisco.fake/csaf/";
const INDEX = `${BASE}changes.csv`;
const TABLE = "vendor_cisco_docs";
let n = 0;

function docId(): { id: string; path: string; url: string } {
  n += 1;
  const id = `cisco-sa-tcs128-${n}`;
  return { id, path: `2026/${id}.json`, url: `${BASE}2026/${id}.json` };
}

const ingester = () => defaultRegistry["vendor-cisco"];
const cfgFor = (extra: Record<string, unknown> = {}) => ({ index_url: INDEX, doc_url_base: BASE, cursor: "2026-12-15T00:00:00.000Z", ...extra });

describe("vendor-cisco ingester", () => {
  it("is registered in defaultRegistry and LEDGER_TABLES", () => {
    expect(defaultRegistry["vendor-cisco"]).toBe(vendorCisco);
    expect(LEDGER_TABLES["vendor-cisco"]).toBe(TABLE);
  });

  it("reads the real changes.csv: one entry per line with a document path", () => {
    const entries = readCiscoIndex(csv, "https://www.cisco.com/.well-known/csaf/");
    expect(entries.length).toBe(20);
    expect(entries[0]).toEqual({
      doc_id: "cisco-sa-cucs-rce-lzhsfrdq",
      url: "https://www.cisco.com/.well-known/csaf/2026/cisco-sa-cucs-rce-lzhsfrdq.json",
      updated_at: "2026-12-15T06:05:06.000Z",
    });
  });

  it("writes one IOS XE row per CVE with the vendor's affected releases, warns on out-of-grammar releases, and a second run writes 0", async () => {
    const d = docId();
    const { body, map } = withFreshCves(doc, ["CVE-2023-20198", "CVE-2023-20273"]);
    const fake = fakeFetch({ [INDEX]: `${d.path},2026-12-15T10:00:00Z\n`, [d.url]: JSON.stringify(body) });
    const cfg = cfgFor();
    const id = await newSource("vendor-cisco", cfg);
    const first = await ingester().run(ctx(id, "vendor-cisco", cfg, fake.fetch));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(2);
    const cve = map["CVE-2023-20198"];
    const [row] = await rowsFor(cve);
    expect(row.component).toBe("cisco:ios_xe");
    expect(row.sources[0].source_id).toBe(`${cve}|cisco:ios_xe`);
    expect(row.affected.length).toBe(177);
    expect(row.affected).toContainEqual({ introduced: "17.9.1a", last_affected: "17.9.1a" });
    expect(row.affected).toContainEqual({ introduced: "16.1.1", last_affected: "16.1.1" });
    expect(row.fixed_versions).toEqual([]);
    expect(row.severity).toEqual({ score: 10, label: "critical" });
    expect(first.warnings?.join(" ")).toContain("16.12.1z1");
    expect((await ledgerRow(TABLE, d.id))?.state).toBe("ok");

    const before = await advisoryCursor();
    const second = await ingester().run(ctx(id, "vendor-cisco", cfg, fake.fetch));
    expect(second.upserted).toBe(0);
    expect(second.fetched).toBe(0);
    expect(await advisoryCursor()).toBe(before);
  });

  it("a newer index time puts an ok document back to pending; its re-read writes 0", async () => {
    const d = docId();
    const { body } = withFreshCves(doc, ["CVE-2023-20198", "CVE-2023-20273"]);
    const routes: Record<string, string> = { [INDEX]: `${d.path},2026-12-15T10:00:00Z\n`, [d.url]: JSON.stringify(body) };
    const fake = fakeFetch(routes);
    const cfg = cfgFor();
    const id = await newSource("vendor-cisco", cfg);
    await ingester().run(ctx(id, "vendor-cisco", cfg, fake.fetch));
    routes[INDEX] = `${d.path},2026-12-15T11:00:00Z\n`;
    const before = await advisoryCursor();
    const again = await ingester().run(ctx(id, "vendor-cisco", { ...cfg, cursor: "2026-12-15T10:00:00.000Z" }, fake.fetch));
    expect(again.fetched).toBe(1);
    expect(again.upserted).toBe(0);
    expect(again.unchanged).toBe(2);
    expect(await advisoryCursor()).toBe(before);
  });

  it("an unknown document format records a warning, a terminal failed ledger row and 0 advisory writes", async () => {
    const d = docId();
    const fake = fakeFetch({ [INDEX]: `${d.path},2026-12-15T10:00:00Z\n`, [d.url]: JSON.stringify({ foo: 1 }) });
    const cfg = cfgFor();
    const id = await newSource("vendor-cisco", cfg);
    const before = await advisoryCursor();
    const res = await ingester().run(ctx(id, "vendor-cisco", cfg, fake.fetch));
    expect(res.upserted).toBe(0);
    expect(res.warnings?.join(" ")).toContain(d.id);
    expect(await advisoryCursor()).toBe(before);
    expect(await ledgerRow(TABLE, d.id)).toEqual({ state: "failed", attempts: 1, next_check_at: null });
  });

  it("a document with only non-catalog products is empty, with 0 writes", async () => {
    const d = docId();
    const only = JSON.parse(JSON.stringify(doc).split("Cisco IOS XE Software").join("Cisco Unified Computing System"));
    const fake = fakeFetch({ [INDEX]: `${d.path},2026-12-15T10:00:00Z\n`, [d.url]: JSON.stringify(only) });
    const cfg = cfgFor();
    const id = await newSource("vendor-cisco", cfg);
    const before = await advisoryCursor();
    await ingester().run(ctx(id, "vendor-cisco", cfg, fake.fetch));
    expect(await advisoryCursor()).toBe(before);
    expect((await ledgerRow(TABLE, d.id))?.state).toBe("empty");
  });

  it("reads only index entries after the cursor and fetches at most max_docs_per_tick documents", async () => {
    const a = docId();
    const b = docId();
    const c = docId();
    const fake = fakeFetch({ [INDEX]: `${c.path},2026-12-15T10:02:00Z\n${b.path},2026-12-15T10:01:00Z\n${a.path},2026-12-14T10:00:00Z\n` });
    const cfg = cfgFor({ max_docs_per_tick: 1, max_attempts: 1 });
    const id = await newSource("vendor-cisco", cfg);
    await ingester().run(ctx(id, "vendor-cisco", cfg, fake.fetch));
    expect(await ledgerRow(TABLE, a.id)).toBeNull();
    expect(fake.calls.filter((u) => u !== INDEX).length).toBe(1);
    const row = await ledgerRow(TABLE, b.id) ?? await ledgerRow(TABLE, c.id);
    expect(row).not.toBeNull();
  });
});
