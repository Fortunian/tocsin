// TCS-124: the cvelist ingester reads the delta after the stored cursor,
// resolves CNA vendor/product pairs through the catalog, maps CVE 5 version
// entries to ranges, and writes idempotently. All fetches go through a fake.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cvelist, mapVersions } from "../../src/ingest/cvelist";
import { defaultRegistry } from "../../src/ingest/registry";
import type { IngestContext } from "../../src/ingest/types";
import realDelta from "../fixtures/cvelist/delta.json";
import freeText from "../fixtures/cvelist/CVE-2021-23017.json";
import outside from "../fixtures/cvelist/CVE-2026-152084.json";
import twoProducts from "../fixtures/cvelist/derived-CVE-2024-7347-plus-openssl.json";

const DELTA_URL = "https://fake.test/cvelist/delta.json";
const recUrl = (id: string) => `https://fake.test/cvelist/${id}.json`;
const RECORDS: Record<string, unknown> = {
  "CVE-2024-7347": twoProducts,
  "CVE-2021-23017": freeText,
  "CVE-2026-152084": outside,
};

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

function change(id: string, at: string) {
  return { cveId: id, cveOrgLink: `https://www.cve.org/CVERecord?id=${id}`, githubLink: recUrl(id), dateUpdated: at };
}

function delta(fetchTime: string, ids: string[]) {
  return {
    fetchTime,
    numberOfChanges: ids.length,
    new: [],
    updated: ids.map((id, i) => change(id, `2026-12-15T04:0${i}:00.000Z`)),
    error: [],
  };
}

function fakeFetch(body: unknown, calls: string[]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === DELTA_URL) return Response.json(body);
    const id = url.replace("https://fake.test/cvelist/", "").replace(".json", "");
    if (RECORDS[id]) return Response.json(RECORDS[id]);
    return new Response("nf", { status: 404 });
  }) as typeof fetch;
}

async function sourceConfig(): Promise<Record<string, unknown>> {
  const r = await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'cvelist'").first<{ config_json: string }>();
  return JSON.parse(r!.config_json) as Record<string, unknown>;
}

async function ctx(body: unknown, calls: string[], extra: Record<string, unknown> = {}): Promise<IngestContext> {
  const config = { ...(await sourceConfig()), delta_url: DELTA_URL, ...extra };
  return { env, source: { id: "cvelist", kind: "cvelist", config }, now: () => new Date("2026-12-15T05:00:00Z"), fetch: fakeFetch(body, calls) };
}

async function rows() {
  const { results } = await env.DB.prepare(
    "SELECT s.source_id, a.ecosystem, a.component, a.doc_json FROM advisory_sources s JOIN advisories a ON a.id = s.advisory_id WHERE s.source = 'cvelist' ORDER BY s.source_id",
  ).all<{ source_id: string; ecosystem: string; component: string; doc_json: string }>();
  return results;
}

const IDS = ["CVE-2024-7347", "CVE-2026-152084", "CVE-2021-23017"];

beforeEach(async () => {
  await env.DB.prepare("UPDATE sources SET config_json = json_set(config_json, '$.cursor', '2026-12-15T03:26:44.333Z') WHERE id = 'cvelist'").run();
});

describe("cvelist ingester", () => {
  it("is registered in defaultRegistry", () => {
    expect(defaultRegistry.cvelist).toBe(cvelist);
  });

  it("writes 2 catalog rows from 3 products, a free-text row with a warning, then 0 writes on a second run", async () => {
    const calls: string[] = [];
    const body = delta("2026-12-15T04:30:00.000Z", IDS);
    const first = await cvelist.run(await ctx(body, calls));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(3);
    const got = await rows();
    expect(got.map((r) => r.source_id)).toEqual([
      "CVE-2021-23017|f5:nginx",
      "CVE-2024-7347|f5:nginx",
      "CVE-2024-7347|openssl:openssl",
    ]);
    for (const r of got) expect(r.ecosystem).toBe("product");

    const ssl = JSON.parse(got[2]!.doc_json);
    expect(ssl.component).toBe("openssl:openssl");
    expect(ssl.affected).toEqual(expect.arrayContaining([{ introduced: "3.3.0", fixed: "3.3.2" }, { introduced: "3.2.0", fixed: "3.2.3" }]));
    expect(ssl.fixed_versions).toEqual(expect.arrayContaining(["3.3.2", "3.2.3"]));

    const ft = JSON.parse(got[0]!.doc_json);
    expect(ft.affected).toEqual([]);
    expect(ft.action).toMatch(/may affect you/i);
    expect(first.warnings?.join(" ")).toMatch(/CVE-2021-23017.*free-text/);

    expect((await sourceConfig()).cursor).toBe("2026-12-15T04:30:00.000Z");

    // Same delta again: the cursor is at its fetchTime, nothing is read or written.
    const calls2: string[] = [];
    const second = await cvelist.run(await ctx(body, calls2));
    expect(second.upserted).toBe(0);
    expect(calls2).toEqual([DELTA_URL]);

    // A newer delta with the same records: records are read, 0 writes.
    await env.DB.prepare("UPDATE sources SET config_json = json_set(config_json, '$.cursor', '2026-12-15T03:26:44.333Z') WHERE id = 'cvelist'").run();
    const third = await cvelist.run(await ctx(body, []));
    expect(third.upserted).toBe(0);
    expect(third.unchanged).toBe(3);
  });

  it("stops at the write cap and leaves the cursor before the unwritten change", async () => {
    await env.DB.prepare("DELETE FROM advisory_sources WHERE source = 'cvelist'").run();
    const body = delta("2026-12-15T04:30:00.000Z", IDS);
    const r = await cvelist.run(await ctx(body, [], { max_writes_per_tick: 1 }));
    expect(r.upserted).toBe(1);
    expect(r.incomplete).toBe(true);
    expect((await sourceConfig()).cursor).toBe("2026-12-15T03:26:44.333Z");
  });

  it("reads nothing older than the stored cursor (real delta fixture)", async () => {
    const calls: string[] = [];
    const r = await cvelist.run(await ctx(realDelta, calls));
    expect(r.upserted).toBe(0);
    expect(calls).toEqual([DELTA_URL]);
  });
});

describe("mapVersions", () => {
  it("maps lessThan, lessThanOrEqual, exact and free text", () => {
    expect(mapVersions([{ status: "affected", version: "1.0", lessThan: "1.2" }])).toEqual({ affected: [{ introduced: "1.0", fixed: "1.2" }], fixed: ["1.2"], unknown: false });
    expect(mapVersions([{ status: "affected", version: "0", lessThanOrEqual: "2.4.1" }])).toEqual({ affected: [{ introduced: "0", last_affected: "2.4.1" }], fixed: [], unknown: false });
    expect(mapVersions([{ status: "affected", version: "1.5" }])).toEqual({ affected: [{ introduced: "1.5", last_affected: "1.5" }], fixed: [], unknown: false });
    expect(mapVersions([{ status: "affected", version: "versions 0.6 thru 1.20" }]).unknown).toBe(true);
  });
});
