import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { runCheck } from "../../src/check/run";
import { NODE_DEFAULTS } from "../../src/ingest/node-runtime";
import { POST_SQL } from "../../src/ingest/node-runtime-posts";
import { clearNodeLedger, seedNodePosts } from "../ingest/node-ledger-seed.tcs-69";

// TCS-113: a pending Node pre-announcement younger than
// pre_announcement_max_days is not a coverage gap. The node coverage entry of
// /v1/status and /v1/check is complete and carries pending_release. An
// abandoned pre-announcement holds node coverage until
// pre_announcement_max_days + abandoned_hold_days after its publish date.
// Production routes; they read the wall clock, so rows are dated from Date.now().
const BASE = "https://nodejs.org/en/blog/vulnerability/";
const SINCE = "2018-03-01T00:00:00Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString().replace(/\.\d{3}Z$/, "Z");
const ABANDONED_NOTE = `${BASE}x: pre-announcement with no release after 30 days`;

interface PendingRelease {
  post: string;
  url: string;
  published: string;
}
interface Coverage {
  ecosystem: string;
  since: string | null;
  complete: boolean;
  pending_release?: PendingRelease;
}

let ip = 0;
const nextIp = () => `198.51.100.${(ip++ % 250) + 1}`;

// The fields this ticket owns on the node entry.
const owned = (c: Coverage | undefined) => c && { complete: c.complete, pending_release: c.pending_release };

async function statusNode(): Promise<Coverage | undefined> {
  const res = await exports.default.fetch("https://tocsin.test/v1/status", { headers: { "CF-Connecting-IP": nextIp() } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { coverage: Coverage[] };
  return body.coverage.find((x) => x.ecosystem === "node");
}

async function check(query: string): Promise<{ coverage: Coverage[]; skipped: { reason: string }[] }> {
  const res = await exports.default.fetch(`https://tocsin.test/v1/check?${query}`, { headers: { "CF-Connecting-IP": nextIp() } });
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json();
}

async function checkNode(): Promise<Coverage | undefined> {
  return (await check("node=24.3.0")).coverage.find((x) => x.ecosystem === "node");
}

async function row(url: string, published: string, state: "ok" | "empty" | "pending" | "failed", lastError: string | null = null): Promise<void> {
  await seedNodePosts([{ url, published, state, next_check_at: state === "pending" ? new Date(Date.now() + 3_600_000).toISOString() : null }]);
  await env.DB.prepare("UPDATE node_runtime_posts SET last_error = ? WHERE url = ?").bind(lastError, url).run();
}

let seededConfig = "";
beforeEach(async () => {
  await clearNodeLedger();
  await env.DB.prepare("DELETE FROM advisories WHERE ecosystem = 'node'").run();
  await env.DB.prepare("UPDATE sources SET coverage_since = NULL").run();
  await env.DB.prepare("UPDATE sources SET coverage_since = ? WHERE id = 'node-runtime'").bind(SINCE).run();
  seededConfig ||= (await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'node-runtime'").first<{ config_json: string }>())!.config_json;
});

describe("pending_release on the node coverage entry", () => {
  it("(a) a pending pre-announcement 2 days old: complete true plus pending_release on /v1/status and /v1/check; no partial_coverage skip", async () => {
    const url = `${BASE}tcs-113-pending-a`;
    const published = ago(2);
    await row(url, published, "pending");
    const expected = { complete: true, pending_release: { post: "tcs-113-pending-a", url, published } };
    expect(owned(await statusNode())).toEqual(expected);
    const a = await check("node=24.3.0");
    expect(owned(a.coverage.find((c) => c.ecosystem === "node"))).toEqual(expected);
    expect(a.skipped.filter((s) => s.reason === "partial_coverage")).toEqual([]);
  });

  it("(a2) POST /v1/check with runtimes carries the same entry", async () => {
    const url = `${BASE}tcs-113-pending-post`;
    const published = ago(3);
    await row(url, published, "pending");
    const res = await exports.default.fetch("https://tocsin.test/v1/check", {
      method: "POST",
      headers: { "CF-Connecting-IP": nextIp(), "Content-Type": "application/json" },
      body: JSON.stringify({ runtimes: { node: "24.3.0" } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { coverage: Coverage[]; skipped: { reason: string }[] };
    expect(owned(body.coverage.find((c) => c.ecosystem === "node"))).toEqual({ complete: true, pending_release: { post: "tcs-113-pending-post", url, published } });
    expect(body.skipped.filter((s) => s.reason === "partial_coverage")).toEqual([]);
  });

  it("(a3) two pending rows: pending_release names the newest", async () => {
    await row(`${BASE}tcs-113-older`, ago(9), "pending");
    const url = `${BASE}tcs-113-newer`;
    const published = ago(1);
    await row(url, published, "pending");
    expect((await statusNode())?.pending_release).toEqual({ post: "tcs-113-newer", url, published });
  });

  it("(b) a pending row 2 days old plus an abandoned row 40 days old: complete false and pending_release set", async () => {
    const url = `${BASE}tcs-113-pending-b`;
    const published = ago(2);
    await row(url, published, "pending");
    await row(`${BASE}tcs-113-abandoned-b`, ago(40), "failed", ABANDONED_NOTE);
    const expected = { complete: false, pending_release: { post: "tcs-113-pending-b", url, published } };
    expect(owned(await statusNode())).toEqual(expected);
    expect(owned(await checkNode())).toEqual(expected);
  });

  it("baseline: no ledger row: complete true and no pending_release key", async () => {
    const s = await statusNode();
    expect(s?.complete).toBe(true);
    expect(s && "pending_release" in s).toBe(false);
    const c = await checkNode();
    expect(c?.complete).toBe(true);
    expect(c && "pending_release" in c).toBe(false);
  });

  it("coverage_since NULL: node stays partial even with only a pending row", async () => {
    await env.DB.prepare("UPDATE sources SET coverage_since = NULL WHERE id = 'node-runtime'").run();
    await row(`${BASE}tcs-113-nosince`, ago(2), "pending");
    expect((await statusNode())?.complete).toBe(false);
  });
});

describe("held decision table", () => {
  it.each([
    ["abandoned failed 40 days", "failed", 40, ABANDONED_NOTE],
    ["abandoned failed 59 days", "failed", 59, ABANDONED_NOTE],
    ["legacy empty 'after 10 reads', 5 days", "empty", 5, `${BASE}x: pre-announcement with no release after 10 reads`],
    ["pending 31 days (past max, not re-read yet)", "pending", 31, null],
  ] as const)("positive: %s holds node coverage, no pending_release", async (_name, state, days, note) => {
    await row(`${BASE}tcs-113-pos`, ago(days), state, note);
    for (const c of [await statusNode(), await checkNode()]) {
      expect(c?.complete).toBe(false);
      expect(c?.pending_release).toBeUndefined();
    }
  });

  it.each([
    ["abandoned failed 61 days", "failed", 61, ABANDONED_NOTE],
    ["abandoned failed 400 days", "failed", 400, ABANDONED_NOTE],
    ["pending 400 days", "pending", 400, null],
    ["pending 2 days (pending_release only)", "pending", 2, null],
    ["recent failed 'post incomplete' 2 days", "failed", 2, `${BASE}x: post incomplete: no fixed version for 24.x`],
    ["empty 'no CVE headings' 5 days", "empty", 5, `${BASE}x: no CVE headings`],
    ["ok 2 days", "ok", 2, null],
  ] as const)("negative: %s does not hold node coverage", async (_name, state, days, note) => {
    await row(`${BASE}tcs-113-neg`, ago(days), state, note);
    for (const c of [await statusNode(), await checkNode()]) expect(c?.complete).toBe(true);
  });

  it.each([
    ["ok 2 days", "ok", 2, null],
    ["recent failed 'post incomplete' 2 days", "failed", 2, `${BASE}x: post incomplete: no fixed version for 24.x`],
    ["empty 'no CVE headings' 5 days", "empty", 5, `${BASE}x: no CVE headings`],
    ["abandoned failed 10 days", "failed", 10, ABANDONED_NOTE],
    ["pending 31 days", "pending", 31, null],
    ["pending 400 days", "pending", 400, null],
  ] as const)("not a pending release: %s", async (_name, state, days, note) => {
    await row(`${BASE}tcs-113-npr`, ago(days), state, note);
    expect((await statusNode())?.pending_release).toBeUndefined();
    expect((await checkNode())?.pending_release).toBeUndefined();
  });
});

describe("knobs from sources.config_json", () => {
  it("(d) abandoned_hold_days 5 makes a 40-day abandoned row not hold; pre_announcement_max_days 1 makes a 2-day pending row hold and drops pending_release", async () => {
    try {
      await row(`${BASE}tcs-113-knob-abandoned`, ago(40), "failed", ABANDONED_NOTE);
      expect((await statusNode())?.complete).toBe(false);
      await env.DB.prepare("UPDATE sources SET config_json = json_set(config_json, '$.abandoned_hold_days', 5) WHERE id = 'node-runtime'").run();
      expect((await statusNode())?.complete).toBe(true);

      await clearNodeLedger();
      await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'node-runtime'").bind(seededConfig).run();
      await row(`${BASE}tcs-113-knob-pending`, ago(2), "pending");
      expect(owned(await statusNode())).toMatchObject({ complete: true, pending_release: expect.objectContaining({ post: "tcs-113-knob-pending" }) });
      await env.DB.prepare("UPDATE sources SET config_json = json_set(config_json, '$.pre_announcement_max_days', 1) WHERE id = 'node-runtime'").run();
      expect(owned(await statusNode())).toEqual({ complete: false, pending_release: undefined });
    } finally {
      await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'node-runtime'").bind(seededConfig).run();
    }
  });
});

describe("statement count and index", () => {
  it("(e) a check with only an npm dependency sends no hold statement; a node dependency sends exactly one more", async () => {
    const sizes: number[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return (stmts: D1PreparedStatement[]) => (sizes.push(stmts.length), target.batch(stmts));
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const url = `${BASE}tcs-113-batch`;
    const published = ago(2);
    await row(url, published, "pending");
    await runCheck(db, [{ ecosystem: "npm", name: "tcs-113-fixture", version: "1.0.0" }], []);
    const node = await runCheck(db, [{ ecosystem: "node", name: "node", version: "24.3.0" }], []);
    expect(sizes[1] - sizes[0]).toBe(1);
    expect(node.coverage).toEqual([{ ecosystem: "node", since: SINCE, complete: true, pending_release: { post: "tcs-113-batch", url, published } }]);
  });

  it("EXPLAIN: on 500 ledger rows the nodeRelease read uses idx_node_runtime_posts_state_next, no full scan", async () => {
    const states = ["ok", "empty", "pending", "failed"] as const;
    await seedNodePosts(Array.from({ length: 500 }, (_, i) => ({ url: `${BASE}tcs-113-explain-${i}`, published: ago(i), state: states[i % 4], next_check_at: null })));
    expect(POST_SQL.nodeRelease).toBeTypeOf("string");
    const plan = (
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${POST_SQL.nodeRelease}`)
        .bind(new Date().toISOString(), NODE_DEFAULTS.pre_announcement_max_days, NODE_DEFAULTS.abandoned_hold_days)
        .all<{ detail: string }>()
    ).results
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("idx_node_runtime_posts_state_next");
    expect(plan).not.toMatch(/SCAN node_runtime_posts(?! USING)/);
  });
});
