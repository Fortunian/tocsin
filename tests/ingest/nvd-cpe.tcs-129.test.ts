import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cvelist } from "../../src/ingest/cvelist";
import { cpeRanges, nvdCpe } from "../../src/ingest/nvd-cpe";
import { defaultRegistry } from "../../src/ingest/registry";
import type { IngestContext } from "../../src/ingest/types";
import type { Advisory } from "../../src/schema/advisory";
import nginxRecord from "../fixtures/cvelist/CVE-2021-23017.json";
import nginxNvd from "../fixtures/nvd-cpe/cve-2021-23017.json";
import windowPage from "../fixtures/nvd-cpe/window.json";

// TCS-129: the nvd-cpe ingester. Every NVD read goes through a local fake: 0 network calls.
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

const API = "https://nvd.fake/rest/json/cves/2.0";
const NOW = new Date("2026-12-15T10:00:00Z");
let seq = 0;
let cveSeq = 931000;

type Vuln = { cve: { id: string; lastModified: string; [k: string]: unknown } };

// Fixture vulns with fresh CVE ids, so each test owns its rows.
function fresh(vulns: Vuln[]): Vuln[] {
  return vulns.map((v) => {
    cveSeq += 1;
    const id = `CVE-2026-${cveSeq}`;
    return JSON.parse(JSON.stringify(v).split(v.cve.id).join(id)) as Vuln;
  });
}

interface Fake {
  fetch: typeof fetch;
  calls: { url: URL; apiKey: string | null }[];
}

function fakeNvd(vulns: Vuln[], o: { status?: number; pageSize?: number } = {}): Fake {
  const calls: Fake["calls"] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push({ url, apiKey: new Headers(init?.headers).get("apiKey") });
    if (`${url.origin}${url.pathname}` !== API) throw new Error(`fake: unknown url ${url.href}`);
    if (o.status !== undefined) return new Response("unavailable", { status: o.status });
    const start = Number(url.searchParams.get("startIndex") ?? "0");
    const per = Math.min(Number(url.searchParams.get("resultsPerPage") ?? "2000"), o.pageSize ?? 2000);
    const page = vulns.slice(start, start + per);
    return new Response(JSON.stringify({ resultsPerPage: page.length, startIndex: start, totalResults: vulns.length, format: "NVD_CVE", version: "2.0", timestamp: "2026-12-15T10:00:00.000", vulnerabilities: page }));
  }) as typeof fetch;
  return { fetch: f, calls };
}

async function newSource(config: Record<string, unknown>): Promise<string> {
  seq += 1;
  const id = `nvd-cpe-test-${seq}`;
  await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, 'nvd-cpe', 0, ?)").bind(id, JSON.stringify(config)).run();
  return id;
}

async function configOf(id: string): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare("SELECT config_json FROM sources WHERE id = ?").bind(id).first<{ config_json: string }>();
  return JSON.parse(row?.config_json ?? "{}");
}

function ctx(id: string, config: Record<string, unknown>, f: typeof fetch, e: Record<string, unknown> = {}): IngestContext {
  return { env: { ...env, ...e } as IngestContext["env"], source: { id, kind: "nvd-cpe", config: { api_base: API, d1_retry_base_ms: 1, ...config } }, now: () => NOW, fetch: f };
}

// Run with the config the row holds now (as runIngesters does).
async function runRow(id: string, f: typeof fetch, extra: Record<string, unknown> = {}, e: Record<string, unknown> = {}) {
  return nvdCpe.run(ctx(id, { ...(await configOf(id)), ...extra }, f, e));
}

async function rowsFor(cve: string): Promise<Advisory[]> {
  const { results } = await env.DB.prepare("SELECT a.doc_json FROM advisory_cves c JOIN advisories a ON a.id = c.advisory_id WHERE c.cve = ? ORDER BY a.component")
    .bind(cve)
    .all<{ doc_json: string }>();
  return results.map((r) => JSON.parse(r.doc_json) as Advisory);
}

const CURSOR = "2026-12-14T00:00:00.000Z";
const win = windowPage.vulnerabilities as Vuln[];

describe("cpeRanges (pure)", () => {
  const enabled = new Set(["redis:redis", "openssl:openssl", "openbsd:openssh", "haproxy:haproxy", "f5:nginx"]);
  it("maps every bound kind and keeps only enabled catalog products", () => {
    const m = cpeRanges(win[0].cve as never, enabled);
    expect([...m.keys()]).toEqual(["redis:redis"]);
    expect(m.get("redis:redis")).toEqual([
      { introduced: "7.0.0", fixed: "7.2.4" },
      { introduced: "0", last_affected: "6.2.14" },
      { introduced: "7.4.0", last_affected: "7.4.0" },
    ]);
    expect(cpeRanges(win[1].cve as never, enabled).size).toBe(0);
  });

  it("a bare * and a start-excluding bound become check the advisory (null), never dropped", () => {
    const m = cpeRanges(win[2].cve as never, enabled);
    expect(m.get("openssl:openssl")).toBeNull();
    expect(m.get("openbsd:openssh")).toBeNull();
  });

  it("a vulnerable:false platform CPE is ignored even when its product is enabled", () => {
    const m = cpeRanges(win[3].cve as never, new Set([...enabled, "fortinet:fortios"]));
    expect([...m.keys()]).toEqual(["haproxy:haproxy"]);
    expect(m.get("haproxy:haproxy")).toEqual([{ introduced: "2.8.0", fixed: "2.8.5" }]);
  });

  it("a disabled (absent) product writes nothing; nginx 2021-23017 maps start-incl/end-excl", () => {
    const cve = (nginxNvd.vulnerabilities[0] as Vuln).cve as never;
    expect(cpeRanges(cve, new Set()).size).toBe(0);
    expect(cpeRanges(cve, enabled).get("f5:nginx")).toEqual([{ introduced: "0.6.18", fixed: "1.20.1" }]);
  });
});

describe("nvd-cpe ingester", () => {
  it("is registered in defaultRegistry and seeded by migration 0043", async () => {
    expect(defaultRegistry["nvd-cpe"]).toBe(nvdCpe);
    const row = await env.DB.prepare("SELECT kind, enabled, config_json FROM sources WHERE id = 'nvd-cpe'").first<{ kind: string; enabled: number; config_json: string }>();
    expect(row?.kind).toBe("nvd-cpe");
    expect(row?.enabled).toBe(1);
    expect(JSON.parse(row!.config_json).max_writes_per_tick).toBe(200);
  });

  it("reads one lastModStartDate window, writes catalog products only, a second run makes 0 NVD calls", async () => {
    const vulns = fresh(win);
    const id = await newSource({ cursor: CURSOR });
    const fake = fakeNvd(vulns);
    const res = await runRow(id, fake.fetch);
    expect(res.errors).toEqual([]);
    expect(fake.calls).toHaveLength(1);
    const q = fake.calls[0].url.searchParams;
    expect(q.get("lastModStartDate")).toBe(CURSOR);
    expect(q.get("lastModEndDate")).toBe(NOW.toISOString());
    expect(fake.calls[0].apiKey).toBeNull();

    const redis = await rowsFor(vulns[0].cve.id);
    expect(redis.map((d) => [d.ecosystem, d.component])).toEqual([["product", "redis:redis"]]);
    expect(redis[0].affected).toContainEqual({ introduced: "7.0.0", fixed: "7.2.4" });
    expect(redis[0].sources[0]).toMatchObject({ source: "nvd-cpe", source_id: `${vulns[0].cve.id}|redis:redis` });
    expect(await rowsFor(vulns[1].cve.id)).toEqual([]);
    const ssl = await rowsFor(vulns[2].cve.id);
    expect(ssl.map((d) => d.component)).toEqual(["openbsd:openssh", "openssl:openssl"]);
    for (const d of ssl) {
      expect(d.affected).toEqual([]);
      expect(d.action).toMatch(/check the advisory/i);
    }
    expect((await rowsFor(vulns[3].cve.id)).map((d) => d.component)).toEqual(["haproxy:haproxy"]);
    expect((await configOf(id)).cursor).toBe(NOW.toISOString());

    const again = fakeNvd(vulns);
    const second = await runRow(id, again.fetch);
    expect(second.upserted).toBe(0);
    expect(again.calls).toHaveLength(0);
  });

  it("a CVE whose lastModified equals its marker is skipped with 0 writes", async () => {
    const vulns = fresh(win.slice(0, 1));
    const a = await newSource({ cursor: CURSOR });
    expect((await runRow(a, fakeNvd(vulns).fetch)).upserted).toBe(1);
    const b = await newSource({ cursor: CURSOR });
    const res = await runRow(b, fakeNvd(vulns).fetch);
    expect(res.upserted).toBe(0);
    expect(res.unchanged).toBe(0);
  });

  it("merges into the cvelist advisory of the same CVE and product: one row, two sources, NVD ranges", async () => {
    // The real cvelist record of CVE-2021-23017 has free-text versions ("check the advisory").
    cveSeq += 1;
    const cve = `CVE-2026-${cveSeq}`;
    const record = JSON.parse(JSON.stringify(nginxRecord).split("CVE-2021-23017").join(cve));
    const clId = `cvelist-tcs129-${cveSeq}`;
    await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, 'cvelist', 0, '{}')").bind(clId).run();
    const delta = "https://cvelist.fake/delta.json";
    const clFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === delta) return new Response(JSON.stringify({ fetchTime: "2026-12-15T06:00:00Z", new: [{ cveId: cve, githubLink: `https://cvelist.fake/${cve}.json`, dateUpdated: "2026-12-15T05:00:00Z" }], updated: [] }));
      return new Response(JSON.stringify(record));
    }) as typeof fetch;
    const cl = await cvelist.run({ env, source: { id: clId, kind: "cvelist", config: { delta_url: delta, cursor: "2026-12-15T04:00:00Z", d1_retry_base_ms: 1 } }, now: () => NOW, fetch: clFetch });
    expect(cl.upserted).toBe(1);
    expect((await rowsFor(cve))[0].affected).toEqual([]);

    const vulns = [JSON.parse(JSON.stringify(nginxNvd.vulnerabilities[0]).split("CVE-2021-23017").join(cve)) as Vuln];
    const id = await newSource({ cursor: CURSOR });
    const res = await runRow(id, fakeNvd(vulns).fetch);
    expect(res.errors).toEqual([]);
    const rows = await rowsFor(cve);
    expect(rows).toHaveLength(1);
    expect(rows[0].component).toBe("f5:nginx");
    expect(rows[0].sources.map((s) => s.source)).toEqual(["cvelist", "nvd-cpe"]);
    expect(rows[0].sources[1].source_id).toBe(`${cve}|f5:nginx`);
    expect(rows[0].affected).toEqual([{ introduced: "0.6.18", fixed: "1.20.1" }]);
    expect(rows[0].fixed_versions).toEqual(["1.20.1"]);

    // Through the production matcher: nginx 1.20.0 is affected, 1.20.1 is not.
    const check = async (version: string) => {
      const { default: worker } = await import("../../src/index");
      const r = await worker.fetch(
        new Request("https://tocsin.test/v1/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dependencies: [{ ecosystem: "product", name: "nginx", version }] }) }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      return ((await r.json()) as { affected: { cve_ids: string[] }[] }).affected.some((a) => a.cve_ids.includes(cve));
    };
    expect(await check("1.20.0")).toBe(true);
    expect(await check("1.20.1")).toBe(false);
  });

  it("sends the apiKey header only when NVD_API_KEY is set (trimmed)", async () => {
    const id = await newSource({ cursor: CURSOR });
    const fake = fakeNvd([]);
    await runRow(id, fake.fetch, {}, { NVD_API_KEY: " key-fixture\n" });
    expect(fake.calls[0].apiKey).toBe("key-fixture");
  });

  it("reads page 2 of a window by startIndex", async () => {
    const vulns = fresh(win);
    const id = await newSource({ cursor: CURSOR, results_per_page: 2 });
    const fake = fakeNvd(vulns, { pageSize: 2 });
    const res = await runRow(id, fake.fetch);
    expect(res.errors).toEqual([]);
    expect(fake.calls.map((c) => c.url.searchParams.get("startIndex"))).toEqual(["0", "2"]);
    expect((await rowsFor(vulns[3].cve.id)).map((d) => d.component)).toEqual(["haproxy:haproxy"]);
  });

  it("the write cap stops the tick and keeps the cursor at the last fully written CVE", async () => {
    const vulns = fresh(win);
    const id = await newSource({ cursor: CURSOR, max_writes_per_tick: 1 });
    const res = await runRow(id, fakeNvd(vulns).fetch);
    expect(res.upserted).toBe(1);
    expect(res.incomplete).toBe(true);
    expect((await configOf(id)).cursor).toBe("2026-12-14T01:00:00.000Z");
    expect(await rowsFor(vulns[2].cve.id)).toEqual([]);
  });

  it("an NVD 503 is an error and the cursor stays", async () => {
    const id = await newSource({ cursor: CURSOR });
    await expect(runRow(id, fakeNvd([], { status: 503 }).fetch)).rejects.toThrow(/503/);
    expect((await configOf(id)).cursor).toBe(CURSOR);
  });

  it("caps the window at max_window_days", async () => {
    const id = await newSource({ cursor: "2026-01-01T00:00:00.000Z", max_window_days: 10 });
    const fake = fakeNvd([]);
    await runRow(id, fake.fetch);
    expect(fake.calls[0].url.searchParams.get("lastModEndDate")).toBe("2026-01-11T00:00:00.000Z");
    expect((await configOf(id)).cursor).toBe("2026-01-11T00:00:00.000Z");
  });
});
