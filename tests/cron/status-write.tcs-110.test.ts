// TCS-110: the status write of runIngesters survives a D1 overload, and a kev
// run that fails on every retry records last_error while the next run works.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { kev } from "../../src/ingest/kev";
import { runIngesters } from "../../src/ingest/registry";
import type { AdvisoryInput, Ingester } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import kevFeed from "../fixtures/kev/feed.json";
import { reset, spyEnv, type Spy } from "../ingest/d1-spy.tcs-110";
import { createKevFake, FAKE_KEV_URL } from "../ingest/enrich-fake.tcs-7";

// The KV keys of src/ingest/kev.ts (the stored catalog and the sweep watermark).
const KEV_ENTRIES_KEY = "kev:entries";
const KEV_SWEEP_KEY = "kev:sweep";

interface Status {
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

const AFTER = "zz-tcs110-after";
let cveSeq = 1200000;
let seq = 0;
let currentFeed: unknown = { vulnerabilities: [] };
let refused = 0;
let saved: Record<string, unknown> | null = null;
let spy: Spy;

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

beforeEach(async () => {
  saved = await env.DB.prepare("SELECT config_json, enabled, last_run_at, last_ok_at, last_error FROM sources WHERE id = 'kev'").first();
  // runIngesters calls the global fetch: it answers the KEV fake and refuses any other URL.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== FAKE_KEV_URL) {
      refused += 1;
      throw new Error(`real network call refused: ${url}`);
    }
    return createKevFake({ body: currentFeed }).fetch(input, init);
  });
  await env.CURSORS.delete(KEV_ENTRIES_KEY);
  await env.CURSORS.delete(KEV_SWEEP_KEY);
  await env.DB.prepare("UPDATE sources SET enabled = 0").run();
  await env.DB.prepare("UPDATE sources SET enabled = 1, config_json = ?, last_run_at = '2026-12-08T13:31:13.000Z', last_ok_at = '2026-12-03T02:52:39.000Z', last_error = NULL WHERE id = 'kev'")
    .bind(JSON.stringify({ feed_url: FAKE_KEV_URL, d1_retry_attempts: 2, d1_retry_base_ms: 1 }))
    .run();
  await env.DB.prepare("INSERT OR REPLACE INTO sources (id, kind, enabled, config_json) VALUES (?, 'test', 1, '{}')").bind(AFTER).run();
  spy = spyEnv(env);
});

afterEach(async () => {
  if (saved) {
    await env.DB.prepare("UPDATE sources SET config_json = ?, enabled = ?, last_run_at = ?, last_ok_at = ?, last_error = ? WHERE id = 'kev'")
      .bind(saved.config_json, saved.enabled, saved.last_run_at, saved.last_ok_at, saved.last_error)
      .run();
  }
  await env.DB.prepare("DELETE FROM sources WHERE id = ?").bind(AFTER).run();
  vi.mocked(globalThis.fetch).mockRestore();
});

function newCves(n: number): string[] {
  return Array.from({ length: n }, () => {
    cveSeq += 1;
    return `CVE-2026-${cveSeq}`;
  });
}

function setFeed(cves: string[]): void {
  const entry = kevFeed.vulnerabilities[1];
  currentFeed = { ...kevFeed, count: cves.length, vulnerabilities: cves.map((c) => ({ ...entry, cveID: c })) };
}

async function seed(cve: string): Promise<string> {
  seq += 1;
  const sourceId = `GHSA-fixture-tcs110-status-${seq}`;
  const doc: AdvisoryInput = {
    cve_ids: [cve],
    ecosystem: "npm",
    component: `fixture-status110-${seq}`,
    affected: [{ introduced: "0", fixed: "1.0.1" }],
    fixed_versions: ["1.0.1"],
    severity: { score: 9.8, label: "critical" },
    exploited: false,
    published_at: "2026-10-20T00:00:00Z",
    modified_at: "2026-10-20T00:00:00Z",
    summary: "Fixture advisory.",
    action: "Upgrade to 1.0.1 or later.",
    references: [`https://osv.dev/vulnerability/${sourceId}`],
    sources: [{ source: "osv", source_id: sourceId, url: `https://osv.dev/vulnerability/${sourceId}` }],
  };
  await upsertAdvisory(env.DB, doc, { source: "osv", source_id: sourceId });
  const row = await env.DB.prepare("SELECT advisory_id FROM advisory_sources WHERE source = 'osv' AND source_id = ?").bind(sourceId).first<{ advisory_id: string }>();
  return row!.advisory_id;
}

async function status(id: string): Promise<Status> {
  const r = await env.DB.prepare("SELECT last_run_at, last_ok_at, last_error FROM sources WHERE id = ?").bind(id).first<Status>();
  if (!r) throw new Error(`no source ${id}`);
  return r;
}

async function exploited(id: string): Promise<number> {
  const r = await env.DB.prepare("SELECT exploited FROM advisories WHERE id = ?").bind(id).first<{ exploited: number }>();
  return r!.exploited;
}

function afterIngester(): Ingester & { calls: number } {
  const ing = {
    id: AFTER,
    calls: 0,
    async run() {
      ing.calls += 1;
      return { fetched: 1, upserted: 0, unchanged: 0, errors: [] };
    },
  };
  return ing;
}

describe("runIngesters status write (TCS-110)", () => {
  it("case 5: a kev run that fails on every retry records last_error; the next run executes and clears it", async () => {
    const cves = newCves(3);
    const rows = await Promise.all(cves.map((c) => seed(c)));
    setFeed(cves);
    spy.failAllBatches = true;
    const t1 = new Date("2026-12-11T22:10:00.000Z");
    const out = await runIngesters(spy.env, { kev }, () => t1);
    expect(out.find((o) => o.source === "kev")?.status).toBe("failed");
    // 2 attempts in the first run, 2 in the end-of-tick rerun (TCS-117).
    expect(spy.batchSizes).toEqual([3, 3, 3, 3]);
    const failed = await status("kev");
    expect(failed.last_error).toContain("D1 DB is overloaded");
    expect(failed.last_run_at).toBe(t1.toISOString());
    expect(failed.last_ok_at).toBe("2026-12-03T02:52:39.000Z");
    for (const id of rows) expect(await exploited(id)).toBe(0);

    reset(spy);
    const t2 = new Date("2026-12-11T22:20:00.000Z");
    await runIngesters(spy.env, { kev }, () => t2);
    const ok = await status("kev");
    expect(ok.last_ok_at).toBe(t2.toISOString());
    expect(ok.last_run_at).toBe(t2.toISOString());
    expect(ok.last_error).toBeNull();
    for (const id of rows) expect(await exploited(id)).toBe(1);
  });

  it("case 6: an overload on the kev status write is retried; last_run_at moves and the next source still runs", async () => {
    setFeed(newCves(2));
    spy.failMarks = 1;
    const after = afterIngester();
    const t = new Date("2026-12-11T22:30:00.000Z");
    const out = await runIngesters(spy.env, { kev, [AFTER]: after }, () => t);
    expect(out.map((o) => [o.source, o.status])).toEqual([
      ["kev", "ok"],
      [AFTER, "ok"],
    ]);
    const s = await status("kev");
    expect(s.last_run_at).toBe(t.toISOString());
    expect(s.last_ok_at).toBe(t.toISOString());
    expect(s.last_error).toBeNull();
    expect(after.calls).toBe(1);
    expect((await status(AFTER)).last_ok_at).toBe(t.toISOString());
    // kev: 1 failed + 1 retried write; the next source: 1 write.
    expect(spy.markCalls).toBe(3);
  });
});
