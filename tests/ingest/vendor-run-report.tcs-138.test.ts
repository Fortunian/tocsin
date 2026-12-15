import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { defaultRegistry, runIngesters, type SourceOutcome } from "../../src/ingest/registry";
import doc from "../fixtures/vendor-fortinet/fg-ir-26-267.json";
import { withFreshCves } from "./vendor-fake.tcs-128";

// TCS-138: a vendor CSAF run states what it read. A run whose index reads 0
// entries is failed, never ok, and the last good index read is stored on the
// sources row. Every case runs one vendor source through the production
// runIngesters (the registry status write). Every network call goes to a local
// fake; anything else is refused and counted.

const NOW = new Date("2026-12-15T12:00:00.000Z");
const PRIOR = "2026-12-14T09:00:00.000Z";
const FORTINET_INDEX = "https://fortinet.fake.tcs138/ir.xml";
const CISCO_INDEX = "https://cisco.fake.tcs138/changes.csv";

interface Answer {
  status: number;
  body: string;
}
interface Seen {
  url: string;
  headers: Headers;
}

let routes: Record<string, Answer> | null = null;
let seen: Seen[] = [];
let refused = 0;
let fetchSpy: MockInstance;
let wasEnabled: string[] = [];
let seq = 0;

beforeAll(async () => {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (routes === null) {
      refused += 1;
      throw new Error(`real network call refused: ${url}`);
    }
    seen.push({ url, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)) });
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

interface SourceState {
  last_ok_at: string | null;
  last_error: string | null;
  last_index_at: string | null;
  last_index_entries: number | null;
}

// A new source row of this kind, the only enabled one, with a known last index read.
async function newSource(kind: string, config: Record<string, unknown>, lastIndexAt: string | null): Promise<string> {
  seq += 1;
  const id = `tcs138-${kind}-${seq}`;
  await env.DB.prepare("UPDATE sources SET enabled = 0").run();
  await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, ?, 1, ?)")
    .bind(id, kind, JSON.stringify({ d1_retry_base_ms: 1, ...config }))
    .run();
  if (lastIndexAt !== null) {
    await env.DB.prepare("UPDATE sources SET last_index_at = ?, last_index_entries = 7 WHERE id = ?").bind(lastIndexAt, id).run();
  }
  return id;
}

async function runOnly(id: string, kind: string, r: Record<string, Answer>): Promise<SourceOutcome> {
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

async function state(id: string): Promise<SourceState> {
  const row = await env.DB.prepare("SELECT last_ok_at, last_error, last_index_at, last_index_entries FROM sources WHERE id = ?").bind(id).first<SourceState>();
  if (!row) throw new Error(`no source ${id}`);
  return row;
}

const item = (url: string, date: string) => `<item><title>t</title><csaf:link>${url}</csaf:link><pubDate>${date}</pubDate></item>`;
const rss = (items: string[]) => `<?xml version='1.0'?><rss><channel>${items.join("")}</channel></rss>`;
const ok = (body: string): Answer => ({ status: 200, body });
const summaryOf = (o: SourceOutcome) => (o.status === "skipped" ? "" : (o.result?.summary ?? ""));

describe("vendor CSAF run report (TCS-138)", () => {
  it("1. an index answer of 403 is failed: last_error names HTTP 403, last_ok_at and last_index_at do not move", async () => {
    const cfg = { index_url: FORTINET_INDEX, cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-fortinet", cfg, PRIOR);
    const out = await runOnly(id, "vendor-fortinet", { [FORTINET_INDEX]: { status: 403, body: "forbidden" } });
    expect(out.status).toBe("failed");
    const s = await state(id);
    expect(s.last_error).toContain("HTTP 403");
    expect(s.last_ok_at).toBeNull();
    expect(s.last_index_at).toBe(PRIOR);
  });

  it("2. an index of 2 entries, both older than the cursor: ok, summary index_entries=2 new_entries=0, last_index_* written", async () => {
    const cfg = { index_url: FORTINET_INDEX, cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-fortinet", cfg, null);
    const body = rss([
      item("https://fortinet.fake.tcs138/csaf_a_fg-ir-26-1381.json", "Mon, 01 Dec 2026 10:00:00 +0000"),
      item("https://fortinet.fake.tcs138/csaf_b_fg-ir-26-1382.json", "Tue, 02 Dec 2026 10:00:00 +0000"),
    ]);
    const out = await runOnly(id, "vendor-fortinet", { [FORTINET_INDEX]: ok(body) });
    expect(out.status).toBe("ok");
    expect(summaryOf(out)).toContain("index_entries=2");
    expect(summaryOf(out)).toContain("new_entries=0");
    const s = await state(id);
    expect(s.last_index_entries).toBe(2);
    expect(s.last_index_at).toBe(NOW.toISOString());
  });

  it("3a. an empty Fortinet RSS channel (200) is failed with 'index read 0 entries', last_index_at does not move", async () => {
    const cfg = { index_url: FORTINET_INDEX, cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-fortinet", cfg, PRIOR);
    const out = await runOnly(id, "vendor-fortinet", { [FORTINET_INDEX]: ok(rss([])) });
    expect(out.status).toBe("failed");
    const s = await state(id);
    expect(s.last_error).toContain("index read 0 entries");
    expect(s.last_ok_at).toBeNull();
    expect(s.last_index_at).toBe(PRIOR);
    expect(s.last_index_entries).toBe(7);
  });

  it("3b. a Cisco index that answers 200 with an HTML page is failed with 'index read 0 entries'", async () => {
    const cfg = { index_url: CISCO_INDEX, doc_url_base: "https://cisco.fake.tcs138/", cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-cisco", cfg, PRIOR);
    const out = await runOnly(id, "vendor-cisco", { [CISCO_INDEX]: ok("<!doctype html><html><body>Access Denied</body></html>") });
    expect(out.status).toBe("failed");
    const s = await state(id);
    expect(s.last_error).toContain("index read 0 entries");
    expect(s.last_index_at).toBe(PRIOR);
  });

  it("4. one new entry and its document: documents_fetched=1, advisories_written equals the rows written, no user-agent set by Tocsin", async () => {
    const cfg = { index_url: FORTINET_INDEX, cursor: "2026-12-15T00:00:00.000Z" };
    const id = await newSource("vendor-fortinet", cfg, null);
    const url = "https://fortinet.fake.tcs138/csaf_c_fg-ir-26-1383.json";
    const { body } = withFreshCves(doc, ["CVE-2026-126253"]);
    const out = await runOnly(id, "vendor-fortinet", {
      [FORTINET_INDEX]: ok(rss([item(url, "Tue, 15 Dec 2026 10:00:00 +0000")])),
      [url]: ok(JSON.stringify(body)),
    });
    expect(out.status).toBe("ok");
    const written = out.status === "ok" ? out.result.upserted : -1;
    expect(written).toBe(1);
    expect(summaryOf(out)).toContain("index_entries=1");
    expect(summaryOf(out)).toContain("new_entries=1");
    expect(summaryOf(out)).toContain("documents_fetched=1");
    expect(summaryOf(out)).toContain(`advisories_written=${written}`);
    const index = seen.find((x) => x.url === FORTINET_INDEX);
    expect(index).toBeDefined();
    expect(index?.headers.has("user-agent")).toBe(false);
  });
});
