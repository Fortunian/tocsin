import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { LIVE_COVERAGE_KEY, type LiveCoverage } from "../../src/cron/osv-live-coverage";
import { get } from "./seed.tcs-3";

// TCS-111: GET /v1/status adds live_stored, live_skipped and live_at to each
// coverage row from the daily live coverage summary (KV coverage:live:v1),
// beside the backfill figures. Through the production route, with no key.
interface Row {
  ecosystem: string;
  imported: number | null;
  skipped: number | null;
  live_stored: number | null;
  live_skipped: number | null;
  live_at: string | null;
}
const AT = "2026-12-11T05:53:00.000Z";

async function putSummary(ecosystems: LiveCoverage["ecosystems"]): Promise<void> {
  const s: LiveCoverage = { v: 1, at: AT, ecosystems };
  await env.CURSORS.put(LIVE_COVERAGE_KEY, JSON.stringify(s));
}

async function rows(ip: string): Promise<Map<string, Row>> {
  const res = await get("/v1/status", ip);
  expect(res.status).toBe(200);
  const s = (await res.json()) as { coverage: Row[] };
  return new Map(s.coverage.map((c) => [c.ecosystem, c]));
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM backfill").run();
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(JSON.stringify({ ecosystems: ["npm", "PyPI"] })).run();
  await env.DB.prepare(
    "INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped, coverage_since) VALUES ('npm', '2026-10-23T00:00:00Z', '2026-10-23T02:00:00Z', 100, 0, 7, '2016-01-05T00:00:00Z')",
  ).run();
  await env.CURSORS.delete(LIVE_COVERAGE_KEY);
});

describe("/v1/status live coverage fields (TCS-111)", () => {
  it("1. live_stored from the summary, live_skipped = backfill skipped when it is larger, live_at; backfill figures unchanged", async () => {
    await putSummary({ npm: { stored: 190, prefix_skipped: 5, at: AT } });
    const npm = (await rows("203.0.113.111")).get("npm");
    expect(npm).toMatchObject({ imported: 100, skipped: 7, live_stored: 190, live_skipped: 7, live_at: AT });
  });

  it("2. a live prefix count above the backfill skipped wins: live_skipped 9", async () => {
    await putSummary({ npm: { stored: 190, prefix_skipped: 9, at: AT } });
    expect((await rows("203.0.113.112")).get("npm")?.live_skipped).toBe(9);
  });

  it("3. prefix_skipped null (no CSV read yet): live_skipped null, live_stored kept", async () => {
    await putSummary({ npm: { stored: 190, prefix_skipped: null, at: null } });
    const npm = (await rows("203.0.113.113")).get("npm");
    expect(npm).toMatchObject({ live_stored: 190, live_skipped: null, live_at: null });
  });

  it("4. no summary: the 3 fields are null on every row; an ecosystem missing from the summary is null too", async () => {
    let by = await rows("203.0.113.114");
    for (const r of by.values()) expect([r.live_stored, r.live_skipped, r.live_at]).toEqual([null, null, null]);
    await putSummary({ npm: { stored: 190, prefix_skipped: 0, at: AT } });
    by = await rows("203.0.113.115");
    expect(by.get("PyPI")).toMatchObject({ imported: 0, live_stored: null, live_skipped: null, live_at: null });
  });

  it("5. runtime rows carry null live fields", async () => {
    await putSummary({ npm: { stored: 190, prefix_skipped: 0, at: AT }, node: { stored: 5, prefix_skipped: 0, at: AT } });
    expect((await rows("203.0.113.116")).get("node")).toMatchObject({ imported: null, live_stored: null, live_skipped: null, live_at: null });
  });

  it("6. a summary of another shape reads as no summary; the route stays public and 200", async () => {
    await env.CURSORS.put(LIVE_COVERAGE_KEY, JSON.stringify({ v: 2, ecosystems: [] }));
    expect((await rows("203.0.113.117")).get("npm")).toMatchObject({ live_stored: null, live_skipped: null, live_at: null });
  });
});
