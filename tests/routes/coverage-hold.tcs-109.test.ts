import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { NODE_DEFAULTS } from "../../src/ingest/node-runtime";
import { POST_SQL } from "../../src/ingest/node-runtime-posts";
import { runCheck } from "../../src/check/run";
import { clearNodeLedger, seedNodePosts } from "../ingest/node-ledger-seed.tcs-69";

// TCS-109: node coverage is not complete while a recent pre-announcement row
// is abandoned, on GET /v1/status, GET /status and in the coverage block of
// /v1/check, through the production routes. TCS-113 changed two premises: a
// pending pre-announcement inside pre_announcement_max_days is a pending
// release, not a hold (tests/routes/pending-release.tcs-113.test.ts), and the
// hold window is pre_announcement_max_days + abandoned_hold_days. The routes
// read the wall clock, so the rows are dated from Date.now().
const BASE = "https://nodejs.org/en/blog/vulnerability/";
const SINCE = "2018-03-01T00:00:00Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString().replace(/\.\d{3}Z$/, "Z");

interface Coverage {
  ecosystem: string;
  since: string | null;
  complete: boolean;
}

let ip = 0;
const nextIp = () => `203.0.113.${(ip++ % 250) + 1}`;

async function statusNode(): Promise<Coverage | undefined> {
  const res = await exports.default.fetch("https://tocsin.test/v1/status", { headers: { "CF-Connecting-IP": nextIp() } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { coverage: (Coverage & { imported: null })[] };
  const c = body.coverage.find((x) => x.ecosystem === "node");
  return c && { ecosystem: c.ecosystem, since: c.since, complete: c.complete };
}

async function checkNode(query: string): Promise<{ coverage: Coverage[]; skipped: { reason: string; dependency?: { ecosystem: string } }[] }> {
  const res = await exports.default.fetch(`https://tocsin.test/v1/check?${query}`, { headers: { "CF-Connecting-IP": nextIp() } });
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json();
}

async function row(url: string, published: string, state: "ok" | "empty" | "pending" | "failed", lastError: string | null, nextCheck: string | null = null): Promise<void> {
  await seedNodePosts([{ url, published, state, next_check_at: nextCheck }]);
  await env.DB.prepare("UPDATE node_runtime_posts SET last_error = ? WHERE url = ?").bind(lastError, url).run();
}

beforeEach(async () => {
  await clearNodeLedger();
  await env.DB.prepare("DELETE FROM advisories WHERE ecosystem = 'node'").run();
  await env.DB.prepare("UPDATE sources SET coverage_since = NULL").run();
  await env.DB.prepare("UPDATE sources SET coverage_since = ? WHERE id = 'node-runtime'").bind(SINCE).run();
});

describe("node coverage hold (coverage-hold)", () => {
  it("baseline: coverage_since set and no ledger row: node is complete on /v1/status and /v1/check", async () => {
    expect(await statusNode()).toEqual({ ecosystem: "node", since: SINCE, complete: true });
    const a = await checkNode("node=24.3.0");
    expect(a.coverage).toEqual([{ ecosystem: "node", since: SINCE, complete: true }]);
    expect(a.skipped).toEqual([]);
  });

  it("/v1/status and /status: a pending pre-announcement published 2 days ago leaves node complete (TCS-113: a pending release)", async () => {
    await row(`${BASE}tcs-109-pending`, ago(2), "pending", null, new Date(Date.now() + 3_600_000).toISOString());
    expect(await statusNode()).toEqual({ ecosystem: "node", since: SINCE, complete: true });
    const res = await exports.default.fetch("https://tocsin.test/status", { headers: { "CF-Connecting-IP": nextIp() } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(new RegExp(`<tr><td>node</td><td class="nowrap">${SINCE}</td><td>`));
    expect(html).not.toContain(`<tr><td>node</td><td class="nowrap">${SINCE}</td><td>partial</td>`);
  });

  it("/v1/check: the same row leaves the node coverage block complete, and node=24.3.0 is not skipped as partial_coverage (TCS-113)", async () => {
    await row(`${BASE}tcs-109-pending`, ago(2), "pending", null, new Date(Date.now() + 3_600_000).toISOString());
    const a = await checkNode("node=24.3.0");
    expect(a.coverage.map((c) => ({ ecosystem: c.ecosystem, since: c.since, complete: c.complete }))).toEqual([{ ecosystem: "node", since: SINCE, complete: true }]);
    expect(a.skipped).not.toContainEqual(expect.objectContaining({ reason: "partial_coverage" }));
  });

  it("an abandoned row 40 days old makes node complete false (partial) on /status and node=24.3.0 is skipped as partial_coverage", async () => {
    await row(`${BASE}tcs-109-abandoned`, ago(40), "failed", `${BASE}x: pre-announcement with no release after 30 days`);
    const res = await exports.default.fetch("https://tocsin.test/status", { headers: { "CF-Connecting-IP": nextIp() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`<tr><td>node</td><td class="nowrap">${SINCE}</td><td>partial</td><td>-</td></tr>`);
    const a = await checkNode("node=24.3.0");
    expect(a.coverage).toEqual([{ ecosystem: "node", since: SINCE, complete: false }]);
    expect(a.skipped).toContainEqual(expect.objectContaining({ reason: "partial_coverage", since: SINCE }));
  });

  it.each([
    ["an ok row", "ok", 2, null],
    ["a recent failed row with an incomplete-post note", "failed", 2, `${BASE}x: post incomplete: no fixed version for 24.x`],
    ["a recent empty row with 'no CVE headings'", "empty", 5, `${BASE}x: no CVE headings`],
    ["a pending row published 400 days ago", "pending", 400, null],
    ["an abandoned pre-announcement row published 400 days ago", "failed", 400, `${BASE}x: pre-announcement with no release after 30 days`],
  ] as const)("negative: %s does not hold node coverage", async (_name, state, days, note) => {
    await row(`${BASE}tcs-109-neg`, ago(days), state, note);
    expect(await statusNode()).toEqual({ ecosystem: "node", since: SINCE, complete: true });
    expect((await checkNode("node=24.3.0")).coverage).toEqual([{ ecosystem: "node", since: SINCE, complete: true }]);
  });

  it.each([
    ["a failed_terminal row with the 30-day note, 40 days old", "failed", 40, `${BASE}x: pre-announcement with no release after 30 days`],
    ["a legacy empty row 'after 10 reads', 5 days old", "empty", 5, `${BASE}x: pre-announcement with no release after 10 reads`],
  ] as const)("positive: %s holds node coverage", async (_name, state, days, note) => {
    await row(`${BASE}tcs-109-pos`, ago(days), state, note);
    expect(await statusNode()).toEqual({ ecosystem: "node", since: SINCE, complete: false });
    expect((await checkNode("node=24.3.0")).coverage).toEqual([{ ecosystem: "node", since: SINCE, complete: false }]);
  });

  it("abandoned_hold_days from config_json bounds the window (TCS-113): 5 days makes a 40-day-old abandoned row not hold", async () => {
    const seeded = (await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'node-runtime'").first<{ config_json: string }>())!.config_json;
    try {
      await row(`${BASE}tcs-109-window`, ago(40), "failed", `${BASE}x: pre-announcement with no release after 30 days`);
      expect((await statusNode())?.complete).toBe(false);
      await env.DB.prepare("UPDATE sources SET config_json = json_set(config_json, '$.abandoned_hold_days', 5) WHERE id = 'node-runtime'").run();
      expect((await statusNode())?.complete).toBe(true);
    } finally {
      await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'node-runtime'").bind(seeded).run();
    }
  });

  it("a check with only an npm dependency sends no hold statement; a node dependency sends exactly one more", async () => {
    const sizes: number[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return (stmts: D1PreparedStatement[]) => (sizes.push(stmts.length), target.batch(stmts));
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await row(`${BASE}tcs-109-pending`, ago(2), "pending", null);
    const npm = await runCheck(db, [{ ecosystem: "npm", name: "tcs-109-fixture", version: "1.0.0" }], []);
    const node = await runCheck(db, [{ ecosystem: "node", name: "node", version: "24.3.0" }], []);
    expect(sizes[1] - sizes[0]).toBe(1);
    expect(npm.coverage.map((c) => c.ecosystem)).toEqual(["npm"]);
    expect(node.coverage.map((c) => ({ ecosystem: c.ecosystem, since: c.since, complete: c.complete }))).toEqual([{ ecosystem: "node", since: SINCE, complete: true }]);
  });

  it("EXPLAIN: on 500 ledger rows the hold read uses idx_node_runtime_posts_state_next, no full scan", async () => {
    const states = ["ok", "empty", "pending", "failed"] as const;
    await seedNodePosts(
      Array.from({ length: 500 }, (_, i) => ({ url: `${BASE}tcs-109-explain-${i}`, published: ago(i), state: states[i % 4], next_check_at: null })),
    );
    expect(POST_SQL.nodeRelease).toBeTypeOf("string");
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${POST_SQL.nodeRelease}`).bind(new Date().toISOString(), NODE_DEFAULTS.pre_announcement_max_days, NODE_DEFAULTS.abandoned_hold_days).all<{ detail: string }>()).results
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("idx_node_runtime_posts_state_next");
    expect(plan).not.toMatch(/SCAN node_runtime_posts(?! USING)/);
  });
});
