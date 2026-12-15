import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { defaultRegistry, runIngesters, type SourceOutcome } from "../../src/ingest/registry";

// TCS-138 (C1): vendor-cisco in import mode (config_json.fetch = "import").
// Workers egress gets HTTP 403 from cisco.com, so the cron no longer fetches
// the Cisco feed: a GitHub Actions job posts it through the import route. The
// cron run reads sources.last_index_at only. A null or stale (over
// import_max_age_hours) index read is failed, never ok. Every case runs one
// source through the production runIngesters. Every network call goes to a
// local fake; anything else is refused and counted.

const NOW = new Date("2026-12-15T12:00:00.000Z");
const HOUR = 3_600_000;
const CISCO_INDEX = "https://cisco.fake.tcs138i/changes.csv";
const FORTINET_INDEX = "https://fortinet.fake.tcs138i/ir.xml";

let routes: Record<string, { status: number; body: string }> | null = null;
let seen: string[] = [];
let refused = 0;
let fetchSpy: MockInstance;
let wasEnabled: string[] = [];
let seq = 0;

beforeAll(async () => {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (routes === null) {
      refused += 1;
      throw new Error(`real network call refused: ${url}`);
    }
    seen.push(url);
    const a = routes[url];
    if (a === undefined) return new Response("not found", { status: 404 });
    return new Response(a.body, { status: a.status });
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { results } = await env.DB.prepare("SELECT id FROM sources WHERE enabled = 1").all<{ id: string }>();
  wasEnabled = results.map((r) => r.id);
});

afterAll(async () => {
  expect(refused).toBe(0);
  fetchSpy.mockRestore();
  vi.restoreAllMocks();
  await env.DB.prepare("UPDATE sources SET enabled = 0").run();
  for (const id of wasEnabled) await env.DB.prepare("UPDATE sources SET enabled = 1 WHERE id = ?").bind(id).run();
});

beforeEach(() => {
  seen = [];
});

async function newSource(kind: string, config: Record<string, unknown>, lastIndexAt: string | null): Promise<string> {
  seq += 1;
  const id = `tcs138i-${kind}-${seq}`;
  await env.DB.prepare("UPDATE sources SET enabled = 0").run();
  await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, ?, 1, ?)")
    .bind(id, kind, JSON.stringify({ d1_retry_base_ms: 1, cursor: "2026-12-15T00:00:00.000Z", ...config }))
    .run();
  if (lastIndexAt !== null) {
    await env.DB.prepare("UPDATE sources SET last_index_at = ?, last_index_entries = 2901 WHERE id = ?").bind(lastIndexAt, id).run();
  }
  return id;
}

async function runOnly(id: string, kind: string, r: Record<string, { status: number; body: string }> = {}): Promise<SourceOutcome> {
  routes = r;
  try {
    const out = await runIngesters(env, { [id]: defaultRegistry[kind] }, () => NOW);
    expect(out.map((o) => o.source)).toEqual([id]);
    return out[0];
  } finally {
    routes = null;
    await env.DB.prepare("UPDATE sources SET enabled = 0 WHERE id = ?").bind(id).run();
  }
}

async function state(id: string): Promise<{ last_ok_at: string | null; last_error: string | null; last_index_at: string | null }> {
  const row = await env.DB.prepare("SELECT last_ok_at, last_error, last_index_at FROM sources WHERE id = ?").bind(id).first<{
    last_ok_at: string | null;
    last_error: string | null;
    last_index_at: string | null;
  }>();
  if (!row) throw new Error(`no source ${id}`);
  return row;
}

const summaryOf = (o: SourceOutcome) => (o.status === "skipped" ? "" : (o.result?.summary ?? ""));
const importCfg = { fetch: "import", import_max_age_hours: 48, index_url: CISCO_INDEX, doc_url_base: "https://cisco.fake.tcs138i/" };
const ago = (h: number) => new Date(NOW.getTime() - h * HOUR).toISOString();

describe("vendor-cisco import mode (TCS-138)", () => {
  it("1. no index read yet (last_index_at null): failed, the error names the import job, 0 fetch calls", async () => {
    const id = await newSource("vendor-cisco", importCfg, null);
    const out = await runOnly(id, "vendor-cisco", { [CISCO_INDEX]: { status: 403, body: "forbidden" } });
    expect(out.status).toBe("failed");
    const s = await state(id);
    expect(s.last_error).toContain("fed by the import job");
    expect(s.last_ok_at).toBeNull();
    expect(seen).toEqual([]);
  });

  it("2. the last index read is 49 hours old: failed, 0 fetch calls", async () => {
    const id = await newSource("vendor-cisco", importCfg, ago(49));
    const out = await runOnly(id, "vendor-cisco", { [CISCO_INDEX]: { status: 403, body: "forbidden" } });
    expect(out.status).toBe("failed");
    expect((await state(id)).last_error).toContain("fed by the import job");
    expect(seen).toEqual([]);
  });

  it("3. the last index read is 1 hour old: ok, summary names fetch=import and index_entries, 0 fetch calls", async () => {
    const id = await newSource("vendor-cisco", importCfg, ago(1));
    const out = await runOnly(id, "vendor-cisco", { [CISCO_INDEX]: { status: 403, body: "forbidden" } });
    expect(out.status).toBe("ok");
    expect(summaryOf(out)).toContain("fetch=import");
    expect(summaryOf(out)).toContain("index_entries=2901");
    const s = await state(id);
    expect(s.last_error).toBeNull();
    expect(s.last_ok_at).toBe(NOW.toISOString());
    expect(seen).toEqual([]);
  });

  it("4. 47 hours old is still inside the 48 h window: ok", async () => {
    const id = await newSource("vendor-cisco", importCfg, ago(47));
    const out = await runOnly(id, "vendor-cisco");
    expect(out.status).toBe("ok");
    expect(seen).toEqual([]);
  });

  it("5. Fortinet with no fetch key still reads its own index from Workers (1 call)", async () => {
    const id = await newSource("vendor-fortinet", { index_url: FORTINET_INDEX }, null);
    const rss = "<?xml version='1.0'?><rss><channel><item><title>t</title><csaf:link>https://fortinet.fake.tcs138i/csaf_x_fg-ir-26-1389.json</csaf:link><pubDate>Mon, 01 Dec 2026 10:00:00 +0000</pubDate></item></channel></rss>";
    const out = await runOnly(id, "vendor-fortinet", { [FORTINET_INDEX]: { status: 200, body: rss } });
    expect(out.status).toBe("ok");
    expect(seen).toEqual([FORTINET_INDEX]);
  });

  it("6. Cisco with fetch set to another value keeps the Workers path (1 index call)", async () => {
    const id = await newSource("vendor-cisco", { ...importCfg, fetch: "worker" }, null);
    const out = await runOnly(id, "vendor-cisco", { [CISCO_INDEX]: { status: 200, body: "2026/cisco-sa-old-x.json,2026-12-01T00:00:00Z\n" } });
    expect(out.status).toBe("ok");
    expect(seen).toEqual([CISCO_INDEX]);
  });
});
