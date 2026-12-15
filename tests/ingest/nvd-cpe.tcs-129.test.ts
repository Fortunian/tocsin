import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cpeRanges, nvdCpe } from "../../src/ingest/nvd-cpe";
import { defaultRegistry } from "../../src/ingest/registry";
import type { IngestContext } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import type { Advisory } from "../../src/schema/advisory";
import nginx from "../fixtures/nvd-cpe/cve-2021-23017.json";
import windowBody from "../fixtures/nvd-cpe/window.json";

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
const NOW = new Date("2026-12-15T12:00:00Z");
let seq = 0;
let cveSeq = 129000;

type Vuln = { cve: Record<string, unknown> & { id: string } };
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

// A fixture vuln with a fresh CVE id, so each test owns its rows.
function fresh(v: Vuln, lastModified = "2026-12-14T10:00:00.000"): Vuln {
  cveSeq += 1;
  const c = clone(v);
  c.cve.id = `CVE-2026-${cveSeq}`;
  c.cve.lastModified = lastModified;
  return c;
}
const nginxVuln = () => (nginx as { vulnerabilities: Vuln[] }).vulnerabilities[0];
const winVulns = () => (windowBody as { vulnerabilities: Vuln[] }).vulnerabilities;

interface Fake {
  fetch: typeof fetch;
  calls: { url: URL; headers: Headers }[];
}
function fakeNvd(vulns: Vuln[], status = 200): Fake {
  const calls: Fake["calls"] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push({ url, headers: new Headers(init?.headers) });
    if (status !== 200) return new Response("busy", { status });
    const start = Number(url.searchParams.get("startIndex") ?? "0");
    const per = Number(url.searchParams.get("resultsPerPage") ?? "2000");
    const page = vulns.slice(start, start + per);
    return new Response(JSON.stringify({ resultsPerPage: page.length, startIndex: start, totalResults: vulns.length, format: "NVD_CVE", version: "2.0", vulnerabilities: page }));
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
function ctx(id: string, config: Record<string, unknown>, f: typeof fetch, e = env): IngestContext {
  return { env: e, source: { id, kind: "nvd-cpe", config: { api_base: API, d1_retry_base_ms: 1, ...config } }, now: () => NOW, fetch: f };
}
async function rowsFor(cve: string): Promise<Advisory[]> {
  const { results } = await env.DB.prepare("SELECT a.doc_json FROM advisory_cves c JOIN advisories a ON a.id = c.advisory_id WHERE c.cve = ? ORDER BY a.component")
    .bind(cve)
    .all<{ doc_json: string }>();
  return results.map((r) => JSON.parse(r.doc_json) as Advisory);
}
const enabled = new Set(["f5:nginx", "redis:redis", "apache:tomcat"]);
const cpe = (criteria: string, extra: Record<string, unknown> = {}) => ({ vulnerable: true, criteria, ...extra });
const configs = (...m: unknown[]) => [{ nodes: [{ operator: "OR", negate: false, cpeMatch: m }] }];

describe("cpeRanges (TCS-129)", () => {
  it("maps NVD bounds to OSV ranges for enabled products only", () => {
    const out = cpeRanges(nginxVuln().cve.configurations as never, enabled);
    expect([...out.keys()]).toEqual(["f5:nginx"]);
    expect(out.get("f5:nginx")).toEqual([
      { introduced: "0.6.18", fixed: "1.20.1" },
      { introduced: "1.21.0", last_affected: "1.21.0" },
    ]);
  });

  it("maps versionEndIncluding to last_affected and a lone end to introduced 0", () => {
    const out = cpeRanges(configs(cpe("cpe:2.3:a:redis:redis:*:*:*:*:*:*:*:*", { versionEndIncluding: "6.2.16" }), cpe("cpe:2.3:a:redis:redis:*:*:*:*:*:*:*:*", { versionEndExcluding: "7.2.6" })) as never, enabled);
    expect(out.get("redis:redis")).toEqual([{ introduced: "0", last_affected: "6.2.16" }, { introduced: "0", fixed: "7.2.6" }]);
  });

  it("stores '*' with no bound and versionStartExcluding as check the advisory (null), never dropped", () => {
    expect(cpeRanges(configs(cpe("cpe:2.3:a:redis:redis:*:*:*:*:*:*:*:*")) as never, enabled).get("redis:redis")).toBeNull();
    expect(cpeRanges(configs(cpe("cpe:2.3:a:redis:redis:*:*:*:*:*:*:*:*", { versionStartExcluding: "1.0", versionEndExcluding: "2.0" })) as never, enabled).get("redis:redis")).toBeNull();
  });

  it("adversarial: vulnerable false, a product name prefix and another product of the vendor do not match", () => {
    const out = cpeRanges(
      configs(
        { vulnerable: false, criteria: "cpe:2.3:a:f5:nginx:1.0.0:*:*:*:*:*:*:*" },
        cpe("cpe:2.3:a:nginx:nginx_ui:*:*:*:*:*:*:*:*", { versionEndExcluding: "2.0.0" }),
        cpe("cpe:2.3:a:f5:nginx_plus:*:*:*:*:*:*:*:*", { versionEndExcluding: "r24" }),
        cpe("cpe:2.3:a:apache:tomcat_connectors:*:*:*:*:*:*:*:*", { versionEndExcluding: "1.2.49" }),
      ) as never,
      enabled,
    );
    expect(out.size).toBe(0);
  });
});

describe("nvd-cpe ingester (TCS-129)", () => {
  it("is in defaultRegistry and its sources row is seeded with a cursor", async () => {
    expect(defaultRegistry["nvd-cpe"]).toBe(nvdCpe);
    const row = await env.DB.prepare("SELECT kind, enabled, config_json FROM sources WHERE id = 'nvd-cpe'").first<{ kind: string; enabled: number; config_json: string }>();
    expect(row?.kind).toBe("nvd-cpe");
    expect(row?.enabled).toBe(1);
    expect(typeof JSON.parse(row?.config_json ?? "{}").cursor).toBe("string");
  });

  it("queries one lastMod window from the cursor and moves the cursor to the window end", async () => {
    const id = await newSource({ cursor: "2026-12-14T00:00:00.000Z" });
    const v = fresh(nginxVuln());
    const fake = fakeNvd([v]);
    const r = await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z" }, fake.fetch));
    expect(r.errors).toEqual([]);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].url.searchParams.get("lastModStartDate")).toBe("2026-12-14T00:00:00.000Z");
    expect(fake.calls[0].url.searchParams.get("lastModEndDate")).toBe(NOW.toISOString());
    expect((await configOf(id)).cursor).toBe(NOW.toISOString());
    const rows = await rowsFor(v.cve.id);
    expect(rows.map((a) => [a.ecosystem, a.component])).toEqual([["product", "f5:nginx"]]);
    expect(rows[0].affected).toEqual([{ introduced: "0.6.18", fixed: "1.20.1" }, { introduced: "1.21.0", last_affected: "1.21.0" }]);
    expect(rows[0].sources.map((s) => s.source_id)).toEqual([`${v.cve.id}|f5:nginx`]);
    expect(rows[0].severity.score).toBe(8.1);
  });

  it("a product outside the catalog and a Rejected CVE write nothing", async () => {
    const [redis, outside, rejected] = winVulns().map((v) => fresh(v));
    const id = await newSource({ cursor: "2026-12-14T00:00:00.000Z" });
    const r = await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z" }, fakeNvd([outside, rejected]).fetch));
    expect(r.errors).toEqual([]);
    expect(r.upserted).toBe(0);
    expect(await rowsFor(outside.cve.id)).toEqual([]);
    expect(await rowsFor(rejected.cve.id)).toEqual([]);
    expect(redis.cve.id).toMatch(/^CVE-/);
  });

  it("merges into the cvelist advisory of the same CVE and product: 1 row, 2 sources, union of ranges", async () => {
    const v = fresh(nginxVuln());
    const cve = v.cve.id;
    await upsertAdvisory(
      env.DB,
      { cve_ids: [cve], ecosystem: "product", component: "f5:nginx", affected: [{ introduced: "0.6.18", fixed: "1.20.1" }], fixed_versions: ["1.20.1"], severity: { label: "unknown" }, exploited: false, published_at: "2021-06-01T13:15:07Z", modified_at: "2021-06-01T13:15:07Z", summary: "cvelist", action: "Upgrade f5:nginx to 1.20.1 or later.", references: [], sources: [{ source: "cvelist", source_id: `${cve}|f5:nginx`, url: `https://www.cve.org/CVERecord?id=${cve}` }] },
      { source: "cvelist", source_id: `${cve}|f5:nginx` },
    );
    const id = await newSource({ cursor: "2026-12-14T00:00:00.000Z" });
    await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z" }, fakeNvd([v]).fetch));
    const rows = await rowsFor(cve);
    expect(rows).toHaveLength(1);
    expect(rows[0].sources.map((s) => s.source)).toEqual(["cvelist", "nvd-cpe"]);
    expect(rows[0].affected).toEqual([{ introduced: "0.6.18", fixed: "1.20.1" }, { introduced: "1.21.0", last_affected: "1.21.0" }]);
  });

  it("a second run with the window inside min_window_minutes makes 0 NVD calls", async () => {
    const id = await newSource({ cursor: "2026-12-14T00:00:00.000Z" });
    const v = fresh(nginxVuln());
    await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z" }, fakeNvd([v]).fetch));
    const second = fakeNvd([v]);
    const r = await nvdCpe.run(ctx(id, await configOf(id), second.fetch));
    expect(second.calls).toHaveLength(0);
    expect(r.upserted).toBe(0);
  });

  it("a CVE whose lastModified equals its marker is skipped with 0 writes", async () => {
    const v = fresh(nginxVuln());
    const a = await newSource({});
    await nvdCpe.run(ctx(a, { cursor: "2026-12-14T00:00:00.000Z" }, fakeNvd([v]).fetch));
    const b = await newSource({});
    const r = await nvdCpe.run(ctx(b, { cursor: "2026-12-14T00:00:00.000Z" }, fakeNvd([v]).fetch));
    expect(r.upserted + r.unchanged).toBe(0);
  });

  it("sends the apiKey header only when NVD_API_KEY is set (trimmed)", async () => {
    const id = await newSource({});
    const without = fakeNvd([]);
    await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z" }, without.fetch, { ...env, NVD_API_KEY: undefined }));
    expect(without.calls[0].headers.has("apiKey")).toBe(false);
    const withKey = fakeNvd([]);
    await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z" }, withKey.fetch, { ...env, NVD_API_KEY: " k-129\n" }));
    expect(withKey.calls[0].headers.get("apiKey")).toBe("k-129");
  });

  it("max_writes_per_tick stops the tick and keeps the cursor", async () => {
    const vs = [fresh(nginxVuln()), fresh(nginxVuln()), fresh(nginxVuln())];
    const id = await newSource({ cursor: "2026-12-14T00:00:00.000Z" });
    const r = await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z", max_writes_per_tick: 2 }, fakeNvd(vs).fetch));
    expect(r.upserted).toBe(2);
    expect(r.incomplete).toBe(true);
    expect((await configOf(id)).cursor).toBe("2026-12-14T00:00:00.000Z");
    expect(await rowsFor(vs[2].cve.id)).toEqual([]);
  });

  it("an NVD 503 is an error and keeps the cursor", async () => {
    const id = await newSource({ cursor: "2026-12-14T00:00:00.000Z" });
    const r = await nvdCpe.run(ctx(id, { cursor: "2026-12-14T00:00:00.000Z" }, fakeNvd([], 503).fetch));
    expect(r.errors.join(" ")).toMatch(/503/);
    expect((await configOf(id)).cursor).toBe("2026-12-14T00:00:00.000Z");
  });

  it("a window longer than max_window_days ends at cursor + max_window_days", async () => {
    const id = await newSource({});
    const fake = fakeNvd([]);
    await nvdCpe.run(ctx(id, { cursor: "2026-01-01T00:00:00.000Z", max_window_days: 120 }, fake.fetch));
    expect(fake.calls[0].url.searchParams.get("lastModEndDate")).toBe("2026-05-01T00:00:00.000Z");
    expect((await configOf(id)).cursor).toBe("2026-05-01T00:00:00.000Z");
  });
});
