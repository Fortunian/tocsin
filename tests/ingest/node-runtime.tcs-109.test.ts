import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { NODE_DEFAULTS, isNodePreAnnouncement, nodeRuntime, normalizeNodePost, parseNodeFeed, parseNodeSecurityPost } from "../../src/ingest/node-runtime";
import { NODE_DIST_KEY } from "../../src/ingest/node-runtime-dist";
import { defaultRegistry, runIngesters, type SourceOutcome } from "../../src/ingest/registry";
import { htmlText } from "../../src/ingest/runtime-text";
import type { IngestContext } from "../../src/ingest/types";
import distEol from "../fixtures/node-eol/index.json?raw";
import novHtml from "../fixtures/node-runtime/2026-11-11.tcs-109.html?raw";
import decHtml from "../fixtures/node-runtime/2026-12-09.tcs-109.html?raw";
import preHtml from "../fixtures/node-runtime/2026-10-14-pre.html?raw";
import octHtml from "../fixtures/node-runtime/2026-10-21.html?raw";
import indexNov from "../fixtures/node-runtime/index-since-2026-11.tcs-109.json?raw";
import indexJuly from "../fixtures/node-runtime/index-since-2026-07.json?raw";
import feedXml from "../fixtures/node-runtime/vulnerability.xml?raw";
import { clearNodeLedger, nodePostRow, seedNodePosts } from "./node-ledger-seed.tcs-69";
import { createRuntimeFake, type FakeAnswer, type RuntimeFake } from "./runtime-fake.tcs-6";

// TCS-109: a Node pre-announcement is never abandoned by a read count, and the
// November and December 2026 posts (CVE headings in <h3>) are read.
// RECORDED pages: the December and November 2026 posts, the 2026-10-14
// pre-announcement, the October 2026 release post and the feed
// (tests/fixtures/node-runtime/README*.md). Feed items added in a test
// (`extra`) are SYNTHETIC (in-test edit, source: assumed); the December and
// November items copy the title, link and pubDate of the recorded 2026-12-11
// feed (README.tcs-109.md).
const FEED = NODE_DEFAULTS.feed_url;
const INDEX = NODE_DEFAULTS.dist_index_url;
const BASE = "https://nodejs.org/en/blog/vulnerability/";
const DEC = `${BASE}december-2026-security-releases`;
const NOV = `${BASE}november-2026-security-releases`;
const NOW = Date.parse("2026-12-11T21:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const pubIso = (ms: number) => iso(ms).replace(/\.\d{3}Z$/, "Z");
const POSTS = parseNodeFeed(feedXml).filter((p) => p.title.toLowerCase().includes("security release"));

// The 8 older CVE ids the December text names outside a CVE heading.
const DEC_OLDER_IDS = ["CVE-2026-106072", "CVE-2026-123865", "CVE-2026-123867", "CVE-2026-123868", "CVE-2026-123871", "CVE-2026-123872", "CVE-2026-48934", "CVE-2026-58040"];

interface Extra {
  title?: string;
  link: string;
  published: string;
}

function feedWith(extra: Extra[]): string {
  const items = extra.map(
    (e) => `<item>\n<title><![CDATA[${e.title ?? "TCS-109 fixture Security Releases"}]]></title>\n<link>${e.link}</link>\n<pubDate>${new Date(e.published).toUTCString()}</pubDate>\n</item>\n`,
  );
  return feedXml.replace("<item>", items.join("") + "<item>");
}

function distSet(...raws: string[]): Set<string> {
  return new Set(raws.flatMap((r) => (JSON.parse(r) as { version: string }[]).map((v) => v.version)));
}

function routes(over: Record<string, FakeAnswer>, extra: Extra[]): Record<string, FakeAnswer> {
  const versions = [...(JSON.parse(indexNov) as unknown[]), ...(JSON.parse(indexJuly) as unknown[]), ...(JSON.parse(distEol) as unknown[])];
  return { [FEED]: feedWith(extra), [INDEX]: JSON.stringify(versions), ...over };
}

// Every recorded feed post has an ok row: only the extra posts and due rows are read.
async function readAll(): Promise<void> {
  await seedNodePosts(POSTS.map((p) => ({ url: p.link, published: p.published, state: "ok" })));
}

const CONFIG = { max_posts: 20, backfill_days: 4000 };
function ctxAt(fetchFn: typeof fetch, now: number, config: Record<string, unknown> = CONFIG): IngestContext {
  return { env, source: { id: "node-runtime", kind: "node-runtime", config, coverage_since: null }, now: () => new Date(now), fetch: fetchFn };
}

let fetchSpy: MockInstance;
const noNetwork = (() => {
  throw new Error("real network call in a TCS-109 test");
}) as never;
beforeAll(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(noNetwork);
});
afterAll(() => fetchSpy.mockRestore());

// The production path: runIngesters over defaultRegistry with only node-runtime enabled.
async function viaRegistry(fake: RuntimeFake, now: number): Promise<SourceOutcome> {
  fetchSpy.mockImplementation(fake.fetch as never);
  await env.DB.prepare("UPDATE sources SET enabled = CASE WHEN id = 'node-runtime' THEN 1 ELSE 0 END").run();
  try {
    const [o] = await runIngesters(env, defaultRegistry, () => new Date(now));
    return o;
  } finally {
    fetchSpy.mockImplementation(noNetwork);
    await env.DB.prepare("UPDATE sources SET enabled = 1").run();
  }
}

async function lastWarning(): Promise<string | null> {
  return (await env.DB.prepare("SELECT last_warning FROM sources WHERE id = 'node-runtime'").first<{ last_warning: string | null }>())?.last_warning ?? null;
}

async function storedCount(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM advisory_sources WHERE source = 'node-runtime'").first<{ n: number }>())?.n ?? -1;
}

let seededConfig = "";
beforeAll(async () => {
  seededConfig = (await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'node-runtime'").first<{ config_json: string }>())!.config_json;
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await env.DB.prepare("DELETE FROM advisories WHERE id IN (SELECT advisory_id FROM advisory_sources WHERE source = 'node-runtime')").run();
  await env.DB.prepare("DELETE FROM advisory_sources WHERE source = 'node-runtime'").run();
  await env.DB.prepare("UPDATE sources SET coverage_since = NULL, last_run_at = NULL, last_ok_at = NULL, last_error = NULL, last_warning = NULL, config_json = ? WHERE id = 'node-runtime'")
    .bind(seededConfig)
    .run();
  await env.CURSORS.delete(NODE_DIST_KEY);
  await clearNodeLedger();
});

describe("the recorded December and November 2026 posts (december fixture, november fixture)", () => {
  it("december fixture: 17 rated CVE headings in <h3>, fixed 22.24.0 / 24.24.0 / 26.15.0, not a pre-announcement; 25 distinct CVE ids on the page; 17 docs", () => {
    const p = parseNodeSecurityPost(decHtml);
    expect(p.unparsed).toEqual([]);
    expect(p.cves).toHaveLength(17);
    expect(Object.fromEntries(p.fixed)).toEqual({ 22: "22.24.0", 24: "24.24.0", 26: "26.15.0" });
    expect(p.cves.find((c) => c.cve === "CVE-2026-143941")).toMatchObject({ rating: "high", lines: [22, 24, 26] });
    expect(isNodePreAnnouncement(decHtml)).toBe(false);

    const onPage = new Set(htmlText(decHtml).match(/CVE-\d{4}-\d{4,}/g));
    expect(onPage.size).toBe(25);
    const inHeadings = new Set(p.cves.map((c) => c.cve));
    expect([...onPage].filter((id) => !inHeadings.has(id)).sort()).toEqual([...DEC_OLDER_IDS].sort());

    const n = normalizeNodePost({ link: DEC, published: "2026-12-09T00:00:00Z" }, decHtml, distSet(indexNov));
    expect(n.incomplete).toBe(false);
    expect(n.preAnnouncement).toBe(false);
    expect(n.docs).toHaveLength(17);
    expect(n.docs.find((d) => d.cve_ids[0] === "CVE-2026-143941")?.fixed_versions).toEqual(["22.24.0", "24.24.0", "26.15.0"]);
  });

  it("november fixture: 16 rated CVE headings, fixed 22.23.5 / 24.22.3 / 26.13.1, not a pre-announcement", () => {
    const p = parseNodeSecurityPost(novHtml);
    expect(p.unparsed).toEqual([]);
    expect(p.cves).toHaveLength(16);
    expect(Object.fromEntries(p.fixed)).toEqual({ 22: "22.23.5", 24: "24.22.3", 26: "26.13.1" });
    expect(isNodePreAnnouncement(novHtml)).toBe(false);
    const n = normalizeNodePost({ link: NOV, published: "2026-11-11T00:00:00Z" }, novHtml, distSet(indexNov));
    expect(n.incomplete).toBe(false);
    expect(n.docs).toHaveLength(16);
  });
});

describe("pre-announcement ledger (pre-announcement)", () => {
  it("pre-announcement: 11 reads then release: pending on every read (no read cap), no 'not read again' warning; read 12 stores the release", async () => {
    const link = `${BASE}tcs-109-late-release`;
    const extra = [{ link, published: pubIso(NOW - 9 * DAY) }];
    await readAll();
    const pre = createRuntimeFake(routes({ [link]: preHtml }, extra));
    for (let i = 0; i < 11; i++) {
      const o = await viaRegistry(pre, NOW + i * 60 * MIN);
      expect(o.status).toBe("ok");
      expect(await nodePostRow(link)).toMatchObject({ state: "pending", attempts: i + 1, next_check_at: iso(NOW + (i + 1) * 60 * MIN) });
    }
    expect(pre.count(link)).toBe(11);
    expect((await lastWarning()) ?? "").not.toContain("not read again");

    const rel = createRuntimeFake(routes({ [link]: octHtml }, extra));
    const o12 = await viaRegistry(rel, NOW + 11 * 60 * MIN);
    expect(o12.status).toBe("ok");
    expect(rel.count(link)).toBe(1);
    expect(await nodePostRow(link)).toMatchObject({ state: "ok", attempts: 0, next_check_at: null });
    expect(await storedCount()).toBe(10);
  });

  it("pre-announcement: backoff: next_check_at = now + 60 min; a run at +59 min does not read the post, a run at +61 min does", async () => {
    const link = `${BASE}tcs-109-backoff`;
    const extra = [{ link, published: pubIso(NOW - 3 * DAY) }];
    await readAll();
    const fake = createRuntimeFake(routes({ [link]: preHtml }, extra));
    await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(await nodePostRow(link)).toMatchObject({ state: "pending", next_check_at: iso(NOW + 60 * MIN) });
    await nodeRuntime.run(ctxAt(fake.fetch, NOW + 59 * MIN));
    expect(fake.count(link)).toBe(1);
    await nodeRuntime.run(ctxAt(fake.fetch, NOW + 61 * MIN));
    expect(fake.count(link)).toBe(2);
  });

  it("pre-announcement: older than 30 days is failed_terminal with one warning and is not read again; 30 days minus 1 hour old is still pending", async () => {
    const link = `${BASE}tcs-109-abandoned`;
    const young = `${BASE}tcs-109-young`;
    const extra = [
      { link, published: pubIso(NOW - 31 * DAY) },
      { link: young, published: pubIso(NOW - 30 * DAY + 60 * MIN) },
    ];
    await readAll();
    const fake = createRuntimeFake(routes({ [link]: preHtml, [young]: preHtml }, extra));
    const r1 = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r1.errors).toEqual([]);
    expect(r1.warnings).toEqual(["tcs-109-abandoned: pre-announcement with no release after 30 days, not read again"]);
    const row = await nodePostRow(link);
    expect(row).toMatchObject({ state: "failed", next_check_at: null, attempts: 1 });
    expect(row?.last_error).toContain(": pre-announcement with no release after 30 days");
    expect(await nodePostRow(young)).toMatchObject({ state: "pending", next_check_at: iso(NOW + 60 * MIN) });

    const r2 = await nodeRuntime.run(ctxAt(fake.fetch, NOW + 30 * DAY));
    expect(r2.warnings ?? []).not.toContainEqual(expect.stringContaining("tcs-109-abandoned"));
    expect(fake.count(link)).toBe(1);
  });

  it("pre-announcement: an abandoned row read again (another parser revision) stays failed_terminal and adds no second warning", async () => {
    const link = `${BASE}tcs-109-abandoned-reread`;
    const extra = [{ link, published: pubIso(NOW - 40 * DAY) }];
    await readAll();
    await seedNodePosts([{ url: link, published: extra[0].published, state: "failed", attempts: 1, parser_rev: "3", next_check_at: null }]);
    const fake = createRuntimeFake(routes({ [link]: preHtml }, extra));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(fake.count(link)).toBe(1);
    expect(r.warnings).toBeUndefined();
    expect(await nodePostRow(link)).toMatchObject({ state: "failed", next_check_at: null, attempts: 1 });
  });

  it("pre-announcement: knob: pre_announcement_max_days 5 makes a 6-day-old pre-announcement failed_terminal", async () => {
    const link = `${BASE}tcs-109-knob`;
    const extra = [{ link, published: pubIso(NOW - 6 * DAY) }];
    await readAll();
    const fake = createRuntimeFake(routes({ [link]: preHtml }, extra));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW, { ...CONFIG, pre_announcement_max_days: 5 }));
    expect(r.warnings).toEqual(["tcs-109-knob: pre-announcement with no release after 5 days, not read again"]);
    expect(await nodePostRow(link)).toMatchObject({ state: "failed", next_check_at: null });
  });

  it("pre-announcement: a legacy terminal empty row of the newest post (old 10-read cap) is pending again on its next read", async () => {
    const link = `${BASE}tcs-109-legacy-empty`;
    const extra = [{ link, published: pubIso(NOW - 2 * DAY) }];
    await readAll();
    await seedNodePosts([{ url: link, published: extra[0].published, state: "empty", attempts: 10 }]);
    const fake = createRuntimeFake(routes({ [link]: preHtml }, extra));
    const r = await nodeRuntime.run(ctxAt(fake.fetch, NOW));
    expect(r.warnings).toBeUndefined();
    expect(await nodePostRow(link)).toMatchObject({ state: "pending", attempts: 1, next_check_at: iso(NOW + 60 * MIN) });
  });
});

const DEC_EXTRA: Extra = { title: "Wednesday, December 9, 2026 Security Releases", link: DEC, published: "2026-12-09T00:00:00Z" };
const NOV_EXTRA: Extra = { title: "Wednesday, November 11, 2026 Security Releases", link: NOV, published: "2026-11-11T00:00:00Z" };

function migration0034(): string[] {
  const m = env.TEST_MIGRATIONS.find((x) => x.name === "0034_node_preannounce_repair.sql");
  expect(m, "migrations/0034_node_preannounce_repair.sql").toBeDefined();
  return m!.queries;
}

async function setLastError(url: string, note: string): Promise<void> {
  await env.DB.prepare("UPDATE node_runtime_posts SET last_error = ? WHERE url = ?").bind(note, url).run();
}

describe("migration 0034 (repair migration)", () => {
  it("repair migration: Dec, Nov and the failed_terminal rows are pending and due; a retrying failed row and an ok row are unchanged; the stale warning is cleared", async () => {
    const stmts = migration0034();
    const term = [0, 1, 2].map((i) => `${BASE}tcs-109-term-${i}`);
    const retrying = `${BASE}tcs-109-retrying`;
    const okUrl = `${BASE}tcs-109-ok`;
    await seedNodePosts([
      { url: DEC, published: DEC_EXTRA.published, state: "empty", attempts: 10 },
      { url: NOV, published: NOV_EXTRA.published, state: "empty", attempts: 10 },
      ...term.map((url) => ({ url, published: "2016-01-01T00:00:00Z", state: "failed" as const, attempts: 1, next_check_at: null })),
      { url: retrying, published: "2026-12-01T00:00:00Z", state: "failed", attempts: 2, next_check_at: "2026-12-12T00:00:00.000Z" },
      { url: okUrl, published: "2026-10-01T00:00:00Z", state: "ok" },
    ]);
    await setLastError(DEC, `${DEC}: pre-announcement with no release after 10 reads`);
    await setLastError(retrying, `${retrying}: no CVE headings`);
    await env.DB.prepare("UPDATE sources SET last_warning = ? WHERE id = 'node-runtime'")
      .bind("december-2026-security-releases: pre-announcement with no release after 10 reads, not read again")
      .run();

    for (const q of stmts) await env.DB.prepare(q).run();

    const now = new Date().toISOString();
    for (const url of [DEC, NOV, ...term]) {
      const row = await nodePostRow(url);
      expect(row, url).toMatchObject({ state: "pending", attempts: 0, last_error: null });
      expect(row!.next_check_at! <= now, url).toBe(true);
      expect(row!.next_check_at, url).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    }
    expect(await nodePostRow(retrying)).toMatchObject({ state: "failed", attempts: 2, next_check_at: "2026-12-12T00:00:00.000Z", last_error: `${retrying}: no CVE headings` });
    expect(await nodePostRow(okUrl)).toMatchObject({ state: "ok", next_check_at: null });
    expect(await lastWarning()).toBeNull();

    // Another warning is kept; a second apply changes nothing more.
    await env.DB.prepare("UPDATE sources SET last_warning = 'tcs-109 other warning' WHERE id = 'node-runtime'").run();
    for (const q of stmts) await env.DB.prepare(q).run();
    expect(await lastWarning()).toBe("tcs-109 other warning");
    expect(await nodePostRow(retrying)).toMatchObject({ state: "failed", attempts: 2 });
  });

  it("repair migration: the knob is seeded as 30, and an edited value (7) is not overwritten", async () => {
    const stmts = migration0034();
    const cfg = async () => JSON.parse((await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'node-runtime'").first<{ config_json: string }>())!.config_json);
    expect(await cfg()).toMatchObject({ pre_announcement_max_days: 30 });
    await env.DB.prepare("UPDATE sources SET config_json = json_remove(config_json, '$.pre_announcement_max_days') WHERE id = 'node-runtime'").run();
    for (const q of stmts) await env.DB.prepare(q).run();
    expect(await cfg()).toMatchObject({ pre_announcement_max_days: 30, max_attempts: 10 });
    await env.DB.prepare("UPDATE sources SET config_json = json_set(config_json, '$.pre_announcement_max_days', 7) WHERE id = 'node-runtime'").run();
    for (const q of stmts) await env.DB.prepare(q).run();
    expect(await cfg()).toMatchObject({ pre_announcement_max_days: 7 });
  });

  it("repair migration: after the repair, one run reads the December and November posts; Dec is ok and GET /v1/events/cve/CVE-2026-143941 is 200", async () => {
    const stmts = migration0034();
    await readAll();
    await seedNodePosts([
      { url: DEC, published: DEC_EXTRA.published, state: "empty", attempts: 10 },
      { url: NOV, published: NOV_EXTRA.published, state: "empty", attempts: 10 },
    ]);
    for (const q of stmts) await env.DB.prepare(q).run();
    const fake = createRuntimeFake(routes({ [DEC]: decHtml, [NOV]: novHtml }, [DEC_EXTRA, NOV_EXTRA]));
    const o = await viaRegistry(fake, Date.now() + MIN);
    expect(o.status).toBe("ok");
    expect(fake.count(DEC)).toBe(1);
    expect(fake.count(NOV)).toBe(1);
    expect(await nodePostRow(DEC)).toMatchObject({ state: "ok" });
    expect(await nodePostRow(NOV)).toMatchObject({ state: "ok" });
    expect(await storedCount()).toBe(33);
    const res = await exports.default.fetch("https://tocsin.test/v1/events/cve/CVE-2026-143941", { headers: { "CF-Connecting-IP": "198.51.100.109" } });
    expect(res.status).toBe(200);
  });
});

describe("GET /v1/status (status)", () => {
  it("status ledger counts keep the 5 keys", async () => {
    await seedNodePosts([{ url: `${BASE}tcs-109-s-pending`, published: pubIso(NOW - DAY), state: "pending", next_check_at: iso(NOW + 60 * MIN) }]);
    const res = await exports.default.fetch("https://tocsin.test/v1/status", { headers: { "CF-Connecting-IP": "198.51.100.110" } });
    expect(res.status).toBe(200);
    const node = ((await res.json()) as { sources: { id: string; ledger?: Record<string, number> }[] }).sources.find((s) => s.id === "node-runtime");
    expect(Object.keys(node?.ledger ?? {}).sort()).toEqual(["empty", "failed_retrying", "failed_terminal", "ok", "pending"]);
    expect(node?.ledger?.pending).toBe(1);
  });
});
