import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CsafFormatError, parseCsaf } from "../../src/ingest/csaf";
import { upsertAdvisory } from "../../src/ingest/upsert";
import type { AdvisoryInput } from "../../src/ingest/types";
import fortinet from "../fixtures/vendor-fortinet/fg-ir-26-267.json";
import { ctx, fakeFetch, newSource, nextCve, rowsFor, withFreshCves } from "./vendor-fake.tcs-128";
import { defaultRegistry } from "../../src/ingest/registry";

// TCS-128: the shared CSAF reader and the vendor-over-cvelist merge priority.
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

const INDEX = "https://fortinet.fake/csaf-test/ir.xml";
let n = 0;

async function runFortinet(body: unknown): Promise<{ warnings: string[]; upserted: number }> {
  n += 1;
  const url = `https://fortinet.fake/csaf-test/fg-ir-27-${n}.json`;
  const xml = `<rss><channel><item><csaf:link>${url}</csaf:link><pubDate>Tue, 15 Dec 2026 10:00:00 +0000</pubDate></item></channel></rss>`;
  const cfg = { index_url: INDEX, cursor: "2026-12-15T00:00:00.000Z" };
  const id = await newSource("vendor-fortinet", cfg);
  const res = await defaultRegistry["vendor-fortinet"].run(ctx(id, "vendor-fortinet", cfg, fakeFetch({ [INDEX]: xml, [url]: JSON.stringify(body) }).fetch));
  return { warnings: res.warnings ?? [], upserted: res.upserted };
}

function cvelistRow(cve: string): AdvisoryInput {
  return {
    cve_ids: [cve],
    ecosystem: "product",
    component: "fortinet:fortios",
    affected: [{ introduced: "7.0.0", fixed: "9.9.9" }],
    fixed_versions: ["9.9.9"],
    severity: { label: "unknown" },
    exploited: false,
    published_at: "2026-11-10T00:00:00Z",
    modified_at: "2026-11-10T00:00:00Z",
    summary: "cvelist text",
    action: "Upgrade.",
    references: [],
    sources: [{ source: "cvelist", source_id: `${cve}|fortinet:fortios`, url: `https://www.cve.org/CVERecord?id=${cve}` }],
  };
}

const VENDOR_AFFECTED = [
  { introduced: "8.0.0", last_affected: "8.0.1" },
  { introduced: "7.6.0", last_affected: "7.6.7" },
  { introduced: "7.4.0", last_affected: "7.4.12" },
  { introduced: "7.2.0", last_affected: "7.2.13" },
];
const VENDOR_FIXED = ["7.2.14", "7.4.13", "7.6.8", "8.0.2"];

describe("CSAF reader", () => {
  it("throws CsafFormatError on a document that is not CSAF 2.x", () => {
    expect(() => parseCsaf({ foo: 1 })).toThrow(CsafFormatError);
    expect(() => parseCsaf({ document: { csaf_version: "1.2", tracking: { id: "x" } }, product_tree: {}, vulnerabilities: [] })).toThrow(CsafFormatError);
  });

  it("cvelist row then vendor row: one advisory, the vendor's affected and fixed versions", async () => {
    const { body, map } = withFreshCves(fortinet, ["CVE-2026-126253"]);
    const cve = map["CVE-2026-126253"];
    await upsertAdvisory(env.DB, cvelistRow(cve), { source: "cvelist", source_id: `${cve}|fortinet:fortios` });
    await runFortinet(body);
    const docs = await rowsFor(cve);
    expect(docs.length).toBe(1);
    expect(docs[0].sources.map((s) => s.source)).toContain("cvelist");
    expect(docs[0].affected).toEqual(VENDOR_AFFECTED);
    expect(docs[0].fixed_versions).toEqual(VENDOR_FIXED);
  });

  it("vendor row then cvelist row: the vendor's affected and fixed versions are kept", async () => {
    const { body, map } = withFreshCves(fortinet, ["CVE-2026-126253"]);
    const cve = map["CVE-2026-126253"];
    await runFortinet(body);
    await upsertAdvisory(env.DB, cvelistRow(cve), { source: "cvelist", source_id: `${cve}|fortinet:fortios` });
    const docs = await rowsFor(cve);
    expect(docs.length).toBe(1);
    expect(docs[0].affected).toEqual(VENDOR_AFFECTED);
    expect(docs[0].fixed_versions).toEqual(VENDOR_FIXED);
  });

  it("a free-text version keeps the row with no range, a check-the-advisory action and a warning", async () => {
    const cve = nextCve();
    const text = JSON.stringify(fortinet)
      .split("CVE-2026-126253").join(cve)
      .replace(/>=\d+\.\d+\.\d+\|<=\d+\.\d+\.\d+/g, "all versions");
    const res = await runFortinet(JSON.parse(text));
    expect(res.upserted).toBe(1);
    const [row] = await rowsFor(cve);
    expect(row.component).toBe("fortinet:fortios");
    expect(row.affected).toEqual([]);
    expect(row.action).toMatch(/check the advisory/i);
    expect(res.warnings.join(" ")).toContain(cve);
  });
});
