import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { NODE_DEFAULTS, nodeRuntime, parseNodeFeed } from "../../src/ingest/node-runtime";
import { NODE_DIST_KEY } from "../../src/ingest/node-runtime-dist";
import { defaultRegistry, runIngesters, type SourceOutcome } from "../../src/ingest/registry";
import type { IngestContext } from "../../src/ingest/types";
import distEol from "../fixtures/node-eol/index.json?raw";
import preHtml from "../fixtures/node-runtime/2026-10-14-pre.html?raw";
import octHtml from "../fixtures/node-runtime/2026-10-21.html?raw";
import indexNov from "../fixtures/node-runtime/index-since-2026-11.tcs-109.json?raw";
import indexJuly from "../fixtures/node-runtime/index-since-2026-07.json?raw";
import feedXml from "../fixtures/node-runtime/vulnerability.xml?raw";
import { clearNodeLedger, nodePostRow, seedNodePosts } from "./node-ledger-seed.tcs-69";
import { createRuntimeFake, type FakeAnswer, type RuntimeFake } from "./runtime-fake.tcs-6";

// TCS-113: a terminal node post older than retry_incomplete_days (365) writes
// no warning; the ledger counts it. RECORDED pages: the 2026-10-14
// pre-announcement, the October 2026 release post (the newest feed post, read
// again on every run) and the feed. Posts added to the feed here (`extra`) and
// the INCOMPLETE and NO_HEADINGS pages are SYNTHETIC (in-test edit, source:
// assumed): INCOMPLETE names a CVE on 4.x with no "Downloads and release
// details" section, so no fixed version is known.
const FEED = NODE_DEFAULTS.feed_url;
const INDEX = NODE_DEFAULTS.dist_index_url;
const BASE = "https://nodejs.org/en/blog/vulnerability/";
const OCT = `${BASE}october-2026-security-releases`;
const NOW = Date.parse("2026-12-11T21:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;
const pubIso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const POSTS = parseNodeFeed(feedXml).filter((p) => p.title.toLowerCase().includes("security release"));
const INCOMPLETE = "<main><h2>Fixture issue (CVE-2015-91130) - (high)</h2><p>This vulnerability affects Node.js 4.x</p></main>";
const NO_HEADINGS = "<main><h2>Summary</h2><p>Nothing to see.</p></main>";

interface Extra {
  link: string;
  published: string;
}

function feedWith(extra: Extra[]): string {
  const items = extra.map((e) => `<item>\n<title><![CDATA[TCS-113 fixture Security Releases]]></title>\n<link>${e.link}</link>\n<pubDate>${new Date(e.published).toUTCString()}</pubDate>\n</item>\n`);
  return feedXml.replace("<item>", items.join("") + "<item>");
}

function routes(over: Record<string, FakeAnswer>, extra: Extra[]): Record<string, FakeAnswer> {
  const versions = [...(JSON.parse(indexNov) as unknown[]), ...(JSON.parse(indexJuly) as unknown[]), ...(JSON.parse(distEol) as unknown[])];
  return { [FEED]: feedWith(extra), [INDEX]: JSON.stringify(versions), [OCT]: octHtml, ...over };
}

async function readAll(): Promise<void> {
  await seedNodePosts(POSTS.map((p) => ({ url: p.link, published: p.published, state: "ok" })));
}

const CONFIG = { max_posts: 20, backfill_days: 4000 };
const ctxAt = (fetchFn: typeof fetch, now: number): IngestContext => ({
  env,
  source: { id: "node-runtime", kind: "node-runtime", config: CONFIG, coverage_since: null },
  now: () => new Date(now),
  fetch: fetchFn,
});

let fetchSpy: MockInstance;
const noNetwork = (() => {
  throw new Error("real network call in a TCS-113 test");
}) as never;
let seededConfig = "";
beforeAll(async () => {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(noNetwork);
  seededConfig = (await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'node-runtime'").first<{ config_json: string }>())!.config_json;
});
afterAll(() => fetchSpy.mockRestore());

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await env.DB.prepare("DELETE FROM advisories WHERE id IN (SELECT advisory_id FROM advisory_sources WHERE source = 'node-runtime')").run();
  await env.DB.prepare("DELETE FROM advisory_sources WHERE source = 'node-runtime'").run();
  await env.DB.prepare("UPDATE sources SET coverage_since = NULL, last_run_at = NULL, last_ok_at = NULL, last_error = NULL, last_warning = NULL, config_json = ? WHERE id = 'node-runtime'")
    .bind(seededConfig)
    .run();
  await env.CURSORS.delete(NODE_DIST_KEY);
  await clearNodeLedger();
  await readAll();
});

// The production path: runIngesters over defaultRegistry with only node-runtime enabled.
async function viaRegistry(fake: RuntimeFake, now: number): Promise<SourceOutcome> {
  fetchSpy.mockImplementation(fake.fetch as never);
  await env.DB.prepare("UPDATE sources SET enabled = CASE WHEN id = 'node-runtime' THEN 1 ELSE 0 END").run();
  await env.DB.prepare("UPDATE sources SET config_json = json_set(config_json, '$.max_posts', 20, '$.backfill_days', 4000) WHERE id = 'node-runtime'").run();
  try {
    const [o] = await runIngesters(env, defaultRegistry, () => new Date(now));
    return o;
  } finally {
    fetchSpy.mockImplementation(noNetwork);
    await env.DB.prepare("UPDATE sources SET enabled = 1").run();
  }
}

describe("no warning for a terminal post older than 365 days", () => {
  it("baseline: the newest recorded post read again gives no warning", async () => {
    const fake = createRuntimeFake(routes({}, []));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.errors).toEqual([]);
    expect(r.warnings).toBeUndefined();
  });

  it("(a) a pre-announcement published 400 days ago: failed, no next check, no warning; the summary still names it", async () => {
    const link = `${BASE}tcs-113-old-pre`;
    const fake = createRuntimeFake(routes({ [link]: preHtml }, [{ link, published: pubIso(NOW - 400 * DAY) }]));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.errors).toEqual([]);
    expect(r.warnings).toBeUndefined();
    expect(r.summary).toContain("tcs-113-old-pre: pre-announcement, older than 30 days, not read again");
    const row = await nodePostRow(link);
    expect(row).toMatchObject({ state: "failed", next_check_at: null });
    expect(row?.last_error).toContain(": pre-announcement with no release after 30 days");
  });

  it("(b) an incomplete post 400 days old: failed terminal, no warning", async () => {
    const link = `${BASE}tcs-113-old-incomplete`;
    const fake = createRuntimeFake(routes({ [link]: INCOMPLETE }, [{ link, published: pubIso(NOW - 400 * DAY) }]));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.warnings).toBeUndefined();
    expect(r.summary).toContain("tcs-113-old-incomplete: incomplete, not read again");
    const row = await nodePostRow(link);
    expect(row).toMatchObject({ state: "failed", next_check_at: null });
    expect(row?.last_error).toContain("older than 365 days, not read again");
  });

  it("(b2) a post 400 days old that answers 404: failed terminal, no warning", async () => {
    const link = `${BASE}tcs-113-old-gone`;
    const fake = createRuntimeFake(routes({ [link]: { status: 404 } }, [{ link, published: pubIso(NOW - 400 * DAY) }]));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.errors).toEqual([]);
    expect(r.warnings).toBeUndefined();
    expect(await nodePostRow(link)).toMatchObject({ state: "failed", next_check_at: null });
  });

  it("(c) a post 400 days old with no CVE heading: empty, no warning", async () => {
    const link = `${BASE}tcs-113-old-empty`;
    const fake = createRuntimeFake(routes({ [link]: NO_HEADINGS }, [{ link, published: pubIso(NOW - 400 * DAY) }]));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.warnings).toBeUndefined();
    expect(r.summary).toContain("tcs-113-old-empty: no CVE headings, not read again");
    expect(await nodePostRow(link)).toMatchObject({ state: "empty", next_check_at: null });
  });

  it("(d) near miss: a pre-announcement 31 days old still gives exactly one warning", async () => {
    const link = `${BASE}tcs-113-abandoned-31`;
    const fake = createRuntimeFake(routes({ [link]: preHtml }, [{ link, published: pubIso(NOW - 31 * DAY) }]));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.warnings).toEqual(["tcs-113-abandoned-31: pre-announcement with no release after 30 days, not read again"]);
  });

  it("(e) near miss: an incomplete post 364 days old is retried and warns", async () => {
    const link = `${BASE}tcs-113-recent-incomplete`;
    const fake = createRuntimeFake(routes({ [link]: INCOMPLETE }, [{ link, published: pubIso(NOW - 364 * DAY) }]));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings?.[0]).toMatch(/^tcs-113-recent-incomplete: post incomplete: no fixed version for 4\.x, read 1 of 10, read again after /);
    expect(await nodePostRow(link)).toMatchObject({ state: "failed", next_check_at: new Date(NOW + 60 * MIN).toISOString() });
  });

  it("(f) through runIngesters: a stale last_warning is cleared, the old posts write none on two runs, and /v1/status counts them", async () => {
    const pre = `${BASE}tcs-113-f-pre`;
    const inc = `${BASE}tcs-113-f-incomplete`;
    const empty = `${BASE}tcs-113-f-empty`;
    const extra = [
      { link: pre, published: pubIso(NOW - 500 * DAY) },
      { link: inc, published: pubIso(NOW - 450 * DAY) },
      { link: empty, published: pubIso(NOW - 420 * DAY) },
    ];
    await env.DB.prepare("UPDATE sources SET last_warning = 'tcs-113 stale warning' WHERE id = 'node-runtime'").run();
    const fake = createRuntimeFake(routes({ [pre]: preHtml, [inc]: INCOMPLETE, [empty]: NO_HEADINGS }, extra));
    for (const at of [NOW, NOW + 8 * DAY]) {
      const o = await viaRegistry(fake, at);
      expect(o.status).toBe("ok");
      expect(o.status === "ok" ? o.result.warnings : ["?"]).toBeUndefined();
      const w = await env.DB.prepare("SELECT last_warning FROM sources WHERE id = 'node-runtime'").first<{ last_warning: string | null }>();
      expect(w?.last_warning).toBeNull();
    }
    expect(fake.count(pre)).toBe(1);
    expect(fake.count(inc)).toBe(1);
    expect(fake.count(empty)).toBe(1);

    const res = await exports.default.fetch("https://tocsin.test/v1/status", { headers: { "CF-Connecting-IP": "198.51.100.113" } });
    expect(res.status).toBe(200);
    const node = ((await res.json()) as { sources: { id: string; last_warning: string | null; ledger?: Record<string, number> }[] }).sources.find((s) => s.id === "node-runtime");
    expect(node?.last_warning).toBeNull();
    expect(node?.ledger?.failed_terminal).toBeGreaterThanOrEqual(2);
    expect(node?.ledger?.empty).toBeGreaterThanOrEqual(1);
  });
});
