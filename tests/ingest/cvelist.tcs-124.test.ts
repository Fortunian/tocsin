import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cvelist } from "../../src/ingest/cvelist";
import { defaultRegistry } from "../../src/ingest/registry";
import type { IngestContext } from "../../src/ingest/types";
import type { Advisory } from "../../src/schema/advisory";
import twoProducts from "../fixtures/cvelist/derived-CVE-2024-7347-plus-openssl.json";
import freeText from "../fixtures/cvelist/CVE-2021-23017.json";
import outside from "../fixtures/cvelist/CVE-2026-152084.json";

// TCS-124: the cvelist ingester. Every feed read goes through a local fake: 0 network calls.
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

const DELTA = "https://cvelist.fake/cves/delta.json";
let seq = 0;
let cveSeq = 924000;

interface Rec {
  id: string;
  body: unknown;
  updated: string;
}

// A real record with its CVE id swapped for a fresh one, so each test owns its rows.
function rec(src: unknown, updated: string): Rec {
  cveSeq += 1;
  const id = `CVE-2026-${cveSeq}`;
  const orig = (src as { cveMetadata: { cveId: string } }).cveMetadata.cveId;
  return { id, body: JSON.parse(JSON.stringify(src).split(orig).join(id)), updated };
}

function fakeFetch(recs: Rec[], fetchTime: string): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url === DELTA) {
      const change = (r: Rec) => ({ cveId: r.id, githubLink: `https://cvelist.fake/${r.id}.json`, dateUpdated: r.updated });
      return new Response(JSON.stringify({ fetchTime, numberOfChanges: recs.length, new: recs.slice(0, 1).map(change), updated: recs.slice(1).map(change), error: [] }));
    }
    const r = recs.find((x) => url === `https://cvelist.fake/${x.id}.json`);
    if (!r) throw new Error(`fake: unknown url ${url}`);
    return new Response(JSON.stringify(r.body));
  }) as typeof fetch;
  return { fetch: f, calls };
}

async function newSource(config: Record<string, unknown>): Promise<string> {
  seq += 1;
  const id = `cvelist-test-${seq}`;
  await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, 'cvelist', 0, ?)").bind(id, JSON.stringify(config)).run();
  return id;
}

function ctx(id: string, config: Record<string, unknown>, f: typeof fetch): IngestContext {
  return { env, source: { id, kind: "cvelist", config: { delta_url: DELTA, d1_retry_base_ms: 1, ...config } }, now: () => new Date("2026-12-15T10:00:00Z"), fetch: f };
}

async function rowsFor(cve: string): Promise<Advisory[]> {
  const { results } = await env.DB.prepare("SELECT a.doc_json FROM advisory_cves c JOIN advisories a ON a.id = c.advisory_id WHERE c.cve = ? ORDER BY a.component")
    .bind(cve)
    .all<{ doc_json: string }>();
  return results.map((r) => JSON.parse(r.doc_json) as Advisory);
}

async function cursorOf(id: string): Promise<string> {
  const row = await env.DB.prepare("SELECT config_json FROM sources WHERE id = ?").bind(id).first<{ config_json: string }>();
  return JSON.parse(row?.config_json ?? "{}").cursor;
}

describe("cvelist ingester", () => {
  it("is registered in defaultRegistry", () => {
    expect(defaultRegistry.cvelist).toBe(cvelist);
  });

  it("writes 2 catalog rows from a record with 3 products, maps lessThan to introduced/fixed, and a second run writes 0", async () => {
    const r = rec(twoProducts, "2026-12-15T05:00:00Z");
    const cfg = { cursor: "2026-12-15T04:00:00Z" };
    const id = await newSource(cfg);
    const fake = fakeFetch([r], "2026-12-15T06:00:00Z");
    const first = await cvelist.run(ctx(id, cfg, fake.fetch));
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(2);
    const docs = await rowsFor(r.id);
    expect(docs.map((d) => d.component)).toEqual(["f5:nginx", "openssl:openssl"]);
    for (const d of docs) {
      expect(d.ecosystem).toBe("product");
      expect(d.sources[0].source_id).toBe(`${r.id}|${d.component}`);
    }
    const ssl = docs[1];
    expect(ssl.affected).toEqual([
      { introduced: "3.3.0", fixed: "3.3.2" },
      { introduced: "3.2.0", fixed: "3.2.3" },
    ]);
    expect(ssl.fixed_versions).toEqual(["3.2.3", "3.3.2"]);
    expect(docs[0].affected).toEqual([
      { introduced: "1.5.13", fixed: "1.26.2" },
      { introduced: "1.27.0", fixed: "1.27.1" },
    ]);
    expect(await cursorOf(id)).toBe("2026-12-15T06:00:00Z");

    const second = await cvelist.run(ctx(id, cfg, fake.fetch));
    expect(second.errors).toEqual([]);
    expect(second.upserted).toBe(0);
    expect(second.unchanged).toBe(2);
    expect(await rowsFor(r.id)).toEqual(docs);
  });

  it("reads only changes after the cursor and skips products outside the catalog", async () => {
    const old = rec(twoProducts, "2026-12-15T03:00:00Z");
    const out = rec(outside, "2026-12-15T05:00:00Z");
    const cfg = { cursor: "2026-12-15T04:00:00Z" };
    const id = await newSource(cfg);
    const fake = fakeFetch([old, out], "2026-12-15T06:00:00Z");
    const res = await cvelist.run(ctx(id, cfg, fake.fetch));
    expect(res.errors).toEqual([]);
    expect(res.upserted).toBe(0);
    expect(fake.calls).not.toContain(`https://cvelist.fake/${old.id}.json`);
    expect(await rowsFor(old.id)).toEqual([]);
    expect(await rowsFor(out.id)).toEqual([]);
  });

  it("stores a free-text version with an unknown range and a warning", async () => {
    const r = rec(freeText, "2026-12-15T05:00:00Z");
    const cfg = { cursor: "2026-12-15T04:00:00Z" };
    const id = await newSource(cfg);
    const res = await cvelist.run(ctx(id, cfg, fakeFetch([r], "2026-12-15T06:00:00Z").fetch));
    expect(res.errors).toEqual([]);
    expect(res.upserted).toBe(1);
    const [doc] = await rowsFor(r.id);
    expect(doc.component).toBe("f5:nginx");
    expect(doc.affected).toEqual([]);
    expect(doc.fixed_versions).toEqual([]);
    expect(doc.action).toMatch(/check the advisory/i);
    expect(res.warnings?.join(" ")).toContain(r.id);
  });

  it("stops at max_writes_per_tick and keeps the cursor before the unread change", async () => {
    const a = rec(freeText, "2026-12-15T05:00:00Z");
    const b = rec(freeText, "2026-12-15T05:30:00Z");
    const cfg = { cursor: "2026-12-15T04:00:00Z", max_writes_per_tick: 1 };
    const id = await newSource(cfg);
    const res = await cvelist.run(ctx(id, cfg, fakeFetch([a, b], "2026-12-15T06:00:00Z").fetch));
    expect(res.upserted).toBe(1);
    expect(res.incomplete).toBe(true);
    expect(await rowsFor(b.id)).toEqual([]);
    expect(await cursorOf(id)).toBe("2026-12-15T05:00:00Z");
  });
});
