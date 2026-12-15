import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { ledgerStatements } from "../../src/ingest/csaf";
import worker from "../../src/index";
import doc from "../fixtures/vendor-cisco/cisco-sa-iosxe-webui-privesc-j22saa4z.json";
import fixtureCsv from "../fixtures/vendor-cisco/changes.csv?raw";
import { withFreshCves } from "../ingest/vendor-fake.tcs-128";

// TCS-138 (C1): the CSAF import route (/v1/internal/import-csaf/:source), the
// Actions script core (scripts/backfill/csaf-import.mjs) and its workflow.
// Workers egress gets HTTP 403 from cisco.com, so a GitHub Actions job reads
// the Cisco feed and posts the index and the documents here. The route never
// fetches a URL. Every case drives the production worker (src/index.ts) with a
// test IMPORT_TOKEN; vendor fetches are local fakes, real network calls are
// refused and counted.
//
// The script and the workflow are loaded through import.meta.glob, so this file
// loads before they exist (red on the base for the right reason).
const TOKEN = "tok-fixture-import-csaf-138";
const ORIGIN = "https://tocsin.test";
const BASE = `${ORIGIN}/v1/internal/import-csaf`;
const DOC_BASE = "https://www.cisco.com/.well-known/csaf/";
const INDEX_URL = `${DOC_BASE}changes.csv`;
const TABLE = "vendor_cisco_docs";

const SCRIPTS = import.meta.glob("../../scripts/backfill/*.mjs");
const WORKFLOWS = import.meta.glob("../../.github/workflows/*.yml", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

interface RunCsafImportArgs {
  base: string;
  token: string;
  source: string;
  indexUrl: string;
  fetchApi: (url: string, init?: RequestInit) => Promise<Response>;
  fetchVendor: (url: string, init?: RequestInit) => Promise<Response>;
  maxRounds?: number;
}
type RunCsafImport = (a: RunCsafImportArgs) => Promise<unknown>;

let refused = 0;
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input instanceof Request ? input.url : input)}`);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await env.DB.prepare(`DELETE FROM ${TABLE}`).run();
});

async function api(url: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), { ...env, IMPORT_TOKEN: TOKEN } as typeof env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
function call(method: string, path: string, body?: unknown, token: string | null = TOKEN): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return api(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

// Each case owns its documents: index times move forward past the cursor.
let seq = 0;
function nextDoc(): { id: string; path: string; url: string; time: string } {
  seq += 1;
  const id = `cisco-sa-tcs138-${seq}`;
  const time = new Date(Date.UTC(2026, 11, 16, seq, 0, 0)).toISOString().replace(".000Z", "Z");
  return { id, path: `2026/${id}.json`, url: `${DOC_BASE}2026/${id}.json`, time };
}
const indexOf = (docs: { path: string; time: string }[]) => docs.map((d) => `${d.path},${d.time}`).join("\n") + "\n";

async function sourceRow(id = "vendor-cisco"): Promise<{ last_index_at: string | null; last_index_entries: number | null; cursor: string | null; fetch: string | null }> {
  const row = await env.DB.prepare(
    "SELECT last_index_at, last_index_entries, json_extract(config_json, '$.cursor') AS cursor, json_extract(config_json, '$.fetch') AS fetch FROM sources WHERE id = ?",
  )
    .bind(id)
    .first<{ last_index_at: string | null; last_index_entries: number | null; cursor: string | null; fetch: string | null }>();
  if (!row) throw new Error(`no source ${id}`);
  return row;
}
async function ledger(docId: string): Promise<{ state: string; attempts: number; next_check_at: string | null } | null> {
  return env.DB.prepare(`SELECT state, attempts, next_check_at FROM ${TABLE} WHERE doc_id = ?`).bind(docId).first();
}
async function vendorRows(cve: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM advisory_sources WHERE source = 'vendor-cisco' AND source_id LIKE ?").bind(`${cve}|%`).first<{ n: number }>();
  return row?.n ?? 0;
}
async function advisoryCursor(): Promise<number> {
  const row = await env.DB.prepare("SELECT COALESCE(MAX(cursor), 0) AS c FROM advisories").first<{ c: number }>();
  return row?.c ?? 0;
}

interface DocsAnswer {
  ok: number;
  empty: number;
  failed: number;
  unknown: number;
  upserted: number;
  unchanged: number;
  deferred: number;
  warnings: string[];
}

describe("/v1/internal/import-csaf (TCS-138)", () => {
  it("the seeded vendor-cisco row is in import mode (migration 0049)", async () => {
    expect((await sourceRow()).fetch).toBe("import");
  });

  it("401 without a bearer token, and nothing is written", async () => {
    const before = await sourceRow();
    expect((await call("GET", "/vendor-cisco", undefined, null)).status).toBe(401);
    expect((await call("POST", "/vendor-cisco/index", { index: fixtureCsv }, null)).status).toBe(401);
    expect(await sourceRow()).toEqual(before);
  });

  it("404 for a source that is not a CSAF vendor (osv)", async () => {
    expect((await call("GET", "/osv")).status).toBe(404);
    expect((await call("POST", "/osv/index", { index: fixtureCsv })).status).toBe(404);
  });

  it("409 for a Workers-fed vendor source (vendor-fortinet), and nothing is written", async () => {
    const before = await sourceRow("vendor-fortinet");
    expect((await call("GET", "/vendor-fortinet")).status).toBe(409);
    expect((await call("POST", "/vendor-fortinet/index", { index: fixtureCsv })).status).toBe(409);
    expect(await sourceRow("vendor-fortinet")).toEqual(before);
  });

  it("422 for an index that reads 0 entries, and nothing is written", async () => {
    const before = await sourceRow();
    const res = await call("POST", "/vendor-cisco/index", { index: "<!doctype html><html><body>Access Denied</body></html>" });
    expect(res.status).toBe(422);
    expect(await sourceRow()).toEqual(before);
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("the index POST stores last_index_at, enqueues the entries after the cursor, moves the cursor; GET lists them in due", async () => {
    const a = nextDoc();
    const b = nextDoc();
    // 19 of the 20 fixture lines are older than the seeded cursor
    // (2026-12-15T00:00:00.000Z, migration 0042): read, never enqueued. The
    // newest fixture line (cisco-sa-cucs-rce-lzhsfrdq, 2026-12-15T06:05:06Z) is
    // newer, so it is enqueued with a and b.
    const FIXTURE_NEW = "cisco-sa-cucs-rce-lzhsfrdq";
    const text = indexOf([b, a]) + fixtureCsv;
    const res = await call("POST", "/vendor-cisco/index", { index: text });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { index_entries: number; new_entries: number; cursor: string };
    expect(body.index_entries).toBe(22);
    expect(body.new_entries).toBe(3);
    expect(body.cursor).toBe(new Date(b.time).toISOString());
    const s = await sourceRow();
    expect(s.last_index_at).not.toBeNull();
    expect(s.last_index_entries).toBe(22);
    expect(s.cursor).toBe(body.cursor);
    expect((await ledger(a.id))?.state).toBe("pending");

    const g = await call("GET", "/vendor-cisco");
    expect(g.status).toBe(200);
    const due = (await g.json()) as { source: string; cursor: string; last_index_at: string; last_index_entries: number; max_docs: number; due: { doc_id: string; url: string }[] };
    expect(due.source).toBe("vendor-cisco");
    expect(due.cursor).toBe(body.cursor);
    expect(due.max_docs).toBe(20);
    expect(due.due.map((d) => d.doc_id).sort()).toEqual([a.id, b.id, FIXTURE_NEW].sort());
    expect(due.due.find((d) => d.doc_id === a.id)?.url).toBe(a.url);
  });

  it("the documents POST writes vendor-cisco product advisories and marks the row ok; a second POST writes 0", async () => {
    const d = nextDoc();
    const { body, map } = withFreshCves(doc, ["CVE-2023-20198", "CVE-2023-20273"]);
    expect((await call("POST", "/vendor-cisco/index", { index: indexOf([d]) })).status).toBe(200);
    const first = await call("POST", "/vendor-cisco/documents", { documents: [{ doc_id: d.id, document: body }] });
    expect(first.status).toBe(200);
    const a1 = (await first.json()) as DocsAnswer;
    expect(a1.ok).toBe(1);
    expect(a1.upserted).toBeGreaterThan(0);
    expect(a1.unknown).toBe(0);
    expect(await vendorRows(map["CVE-2023-20198"])).toBeGreaterThan(0);
    expect((await ledger(d.id))?.state).toBe("ok");
    const cursor = await advisoryCursor();

    const second = (await (await call("POST", "/vendor-cisco/documents", { documents: [{ doc_id: d.id, document: body }] })).json()) as DocsAnswer;
    expect(second.upserted).toBe(0);
    expect(second.unchanged).toBe(a1.upserted);
    expect(await advisoryCursor()).toBe(cursor);
  });

  it("an unknown doc_id is counted in unknown and writes nothing", async () => {
    const { body, map } = withFreshCves(doc, ["CVE-2023-20198", "CVE-2023-20273"]);
    const res = await call("POST", "/vendor-cisco/documents", { documents: [{ doc_id: "cisco-sa-never-indexed", document: body }] });
    expect(res.status).toBe(200);
    const a = (await res.json()) as DocsAnswer;
    expect(a.unknown).toBe(1);
    expect(a.upserted).toBe(0);
    expect(await vendorRows(map["CVE-2023-20198"])).toBe(0);
    expect(await ledger("cisco-sa-never-indexed")).toBeNull();
  });

  it("an error item marks the ledger row failed with a next_check_at", async () => {
    const d = nextDoc();
    expect((await call("POST", "/vendor-cisco/index", { index: indexOf([d]) })).status).toBe(200);
    const res = await call("POST", "/vendor-cisco/documents", { documents: [{ doc_id: d.id, error: "HTTP 503" }] });
    expect(res.status).toBe(200);
    const a = (await res.json()) as DocsAnswer;
    expect(a.failed).toBe(1);
    const row = await ledger(d.id);
    expect(row?.state).toBe("failed");
    expect(row?.attempts).toBe(1);
    expect(row?.next_check_at).not.toBeNull();
  });

  it("more than max_docs_per_tick (20) items answers 413 and writes nothing", async () => {
    const d = nextDoc();
    expect((await call("POST", "/vendor-cisco/index", { index: indexOf([d]) })).status).toBe(200);
    const items = Array.from({ length: 21 }, () => ({ doc_id: d.id, error: "HTTP 503" }));
    expect((await call("POST", "/vendor-cisco/documents", { documents: items })).status).toBe(413);
    expect((await ledger(d.id))?.state).toBe("pending");
  });

  it("the byIds ledger read seeks the primary key (EXPLAIN QUERY PLAN on 2,000 seeded rows)", async () => {
    const ins = env.DB.prepare(`INSERT INTO ${TABLE} (doc_id, url, updated_at, state, attempts) VALUES (?, ?, '2026-01-01T00:00:00Z', 'ok', 0)`);
    const stmts = Array.from({ length: 2000 }, (_, i) => ins.bind(`cisco-sa-explain-${i}`, `${DOC_BASE}x/${i}.json`));
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
    const sql = (ledgerStatements(TABLE) as Record<string, string>).byIds;
    expect(typeof sql).toBe("string");
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(JSON.stringify(["cisco-sa-explain-1", "cisco-sa-explain-2"])).all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("\n");
    expect(plan).toMatch(/SEARCH vendor_cisco_docs USING (INDEX sqlite_autoindex_vendor_cisco_docs_1|PRIMARY KEY)/);
    expect(plan).not.toMatch(/SCAN vendor_cisco_docs/);
  });
});

describe("scripts/backfill/csaf-import.mjs against the worker (TCS-138)", () => {
  async function loadScript(): Promise<RunCsafImport> {
    const load = SCRIPTS["../../scripts/backfill/csaf-import.mjs"];
    expect(load, "scripts/backfill/csaf-import.mjs exists").toBeDefined();
    const mod = (await load()) as { runCsafImport?: RunCsafImport };
    expect(typeof mod.runCsafImport).toBe("function");
    return mod.runCsafImport!;
  }

  interface VendorCall {
    url: string;
    headers: Headers;
  }
  function vendor(routes: Record<string, { status: number; body: string }>, calls: VendorCall[]) {
    return async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, headers: new Headers(init?.headers) });
      const a = routes[url];
      if (a === undefined) return new Response("not found", { status: 404 });
      return new Response(a.body, { status: a.status });
    };
  }
  const fetchApi = (url: string, init?: RequestInit) => api(url, init);

  it("2 runs: the first writes the document's advisories, the second writes 0; every vendor request has the tocsin-import UA and no Mozilla", async () => {
    const runCsafImport = await loadScript();
    const d = nextDoc();
    const { body, map } = withFreshCves(doc, ["CVE-2023-20198", "CVE-2023-20273"]);
    const calls: VendorCall[] = [];
    const fetchVendor = vendor({ [INDEX_URL]: { status: 200, body: indexOf([d]) }, [d.url]: { status: 200, body: JSON.stringify(body) } }, calls);
    const args = { base: ORIGIN, token: TOKEN, source: "vendor-cisco", indexUrl: INDEX_URL, fetchApi, fetchVendor, maxRounds: 5 };

    await runCsafImport(args);
    const written = await vendorRows(map["CVE-2023-20198"]);
    expect(written).toBeGreaterThan(0);
    expect((await ledger(d.id))?.state).toBe("ok");
    expect(calls.map((c) => c.url)).toEqual([INDEX_URL, d.url]);
    const cursor = await advisoryCursor();

    await runCsafImport(args);
    expect(await vendorRows(map["CVE-2023-20198"])).toBe(written);
    expect(await advisoryCursor()).toBe(cursor);

    expect(calls.length).toBeGreaterThan(2);
    for (const c of calls) {
      expect(c.headers.get("user-agent") ?? "").toMatch(/^tocsin-import/);
      for (const [, v] of c.headers) expect(v).not.toContain("Mozilla");
    }
  });

  it("an index answer of 403 ends with an error and writes nothing", async () => {
    const runCsafImport = await loadScript();
    const before = await sourceRow();
    const calls: VendorCall[] = [];
    const fetchVendor = vendor({ [INDEX_URL]: { status: 403, body: "forbidden" } }, calls);
    const out = await runCsafImport({ base: ORIGIN, token: TOKEN, source: "vendor-cisco", indexUrl: INDEX_URL, fetchApi, fetchVendor, maxRounds: 5 }).then(
      (v) => ({ v, e: undefined as unknown }),
      (e: unknown) => ({ v: undefined, e }),
    );
    const failed = out.e !== undefined || (typeof out.v === "object" && out.v !== null && "error" in out.v && Boolean((out.v as { error: unknown }).error));
    expect(failed).toBe(true);
    expect(await sourceRow()).toEqual(before);
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe(".github/workflows/import-cisco.yml (TCS-138)", () => {
  it("the workflow glob reads .github/workflows (sanity: backfill-product.yml is there)", () => {
    expect(Object.keys(WORKFLOWS)).toContain("../../.github/workflows/backfill-product.yml");
  });

  it("is scheduled and dispatchable, passes TOCSIN_IMPORT_TOKEN as IMPORT_TOKEN, runs csaf-import.mjs for vendor-cisco, no browser UA", () => {
    const text = WORKFLOWS["../../.github/workflows/import-cisco.yml"];
    expect(text, ".github/workflows/import-cisco.yml exists").toBeDefined();
    const w = parse(text) as {
      on: { schedule?: { cron: string }[]; workflow_dispatch?: unknown };
      env?: Record<string, string>;
      jobs: Record<string, { env?: Record<string, string>; steps: { run?: string; env?: Record<string, string> }[] }>;
    };
    expect(w.on.schedule?.[0]?.cron).toBeTruthy();
    expect("workflow_dispatch" in w.on).toBe(true);
    const job = Object.values(w.jobs)[0];
    const step = job.steps.find((s) => s.run?.includes("scripts/backfill/csaf-import.mjs"));
    expect(step?.run).toContain("--source vendor-cisco");
    const envs = { ...(w.env ?? {}), ...(job.env ?? {}), ...(step?.env ?? {}) };
    expect(envs.IMPORT_TOKEN).toMatch(/secrets\.TOCSIN_IMPORT_TOKEN/);
    expect(text).not.toContain("Mozilla");
  });
});
