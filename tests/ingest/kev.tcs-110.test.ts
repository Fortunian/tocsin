// TCS-110: the KEV ingester diffs the catalog against the stored copy, writes
// in bounded batches, retries a D1 overload, and sweeps later advisories.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isD1Overload, withD1Retry } from "../../src/ingest/d1-retry";
import { KEV_SQL, KevHttpError, kev } from "../../src/ingest/kev";
import type { AdvisoryInput, IngestContext, RunResult } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import kevFeed from "../fixtures/kev/feed.json";
import { OVERLOAD_MESSAGE, reset, spyEnv, type Spy } from "./d1-spy.tcs-110";
import { createKevFake, FAKE_KEV_URL } from "./enrich-fake.tcs-7";

// The KV keys of src/ingest/kev.ts (the stored catalog and the sweep watermark).
const KEV_ENTRIES_KEY = "kev:entries";
const KEV_SWEEP_KEY = "kev:sweep";

// Every KEV read goes through the fake: 0 real network calls in this file.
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

let spy: Spy;
beforeEach(async () => {
  await env.CURSORS.delete(KEV_ENTRIES_KEY);
  await env.CURSORS.delete(KEV_SWEEP_KEY);
  spy = spyEnv(env);
});

let seq = 0;
let cveSeq = 1100000;
function newCve(): string {
  cveSeq += 1;
  return `CVE-2026-${cveSeq}`;
}
function newCves(n: number): string[] {
  return Array.from({ length: n }, () => newCve());
}

async function seed(cve: string): Promise<string> {
  seq += 1;
  const sourceId = `GHSA-fixture-tcs110-kev-${seq}`;
  const doc: AdvisoryInput = {
    cve_ids: [cve],
    ecosystem: "npm",
    component: `fixture-kev110-${seq}`,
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
  if (!row) throw new Error("seed failed");
  return row.advisory_id;
}

async function exploited(id: string): Promise<number> {
  const r = await env.DB.prepare("SELECT exploited FROM advisories WHERE id = ?").bind(id).first<{ exploited: number }>();
  if (!r) throw new Error(`no row ${id}`);
  return r.exploited;
}

type Entry = (typeof kevFeed.vulnerabilities)[number];
function feed(cves: string[], patch: (cve: string) => Partial<Entry> = () => ({})): unknown {
  const entry = kevFeed.vulnerabilities[1];
  return { ...kevFeed, count: cves.length, vulnerabilities: cves.map((c) => ({ ...entry, cveID: c, ...patch(c) })) };
}

function run(cves: string[], config: Record<string, unknown> = {}, patch?: (cve: string) => Partial<Entry>): Promise<RunResult> {
  const ctx: IngestContext = {
    env: spy.env,
    source: { id: "kev", kind: "kev", config: { feed_url: FAKE_KEV_URL, d1_retry_base_ms: 1, ...config } },
    now: () => new Date("2026-12-11T22:00:00Z"),
    fetch: createKevFake({ body: feed(cves, patch) }).fetch,
  };
  return kev.run(ctx);
}

async function stored(): Promise<Record<string, Record<string, unknown>>> {
  const v = await env.CURSORS.get<{ v: number; entries: Record<string, Record<string, unknown>> }>(KEV_ENTRIES_KEY, "json");
  return v?.entries ?? {};
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const bound = () => spy.matchBinds.flat();

describe("kev diff against the stored catalog (TCS-110)", () => {
  it("case 1: 1,800 stored entries + 8 new: the match binds only the 8, and 8 rows are written", async () => {
    const old = newCves(1800);
    const oldRows = await Promise.all(old.slice(0, 5).map((c) => seed(c)));
    const first = await run(old);
    expect(first.errors).toEqual([]);
    expect(first.upserted).toBe(5);
    for (const id of oldRows) expect(await exploited(id)).toBe(1);
    expect(Object.keys(await stored())).toHaveLength(1800);

    const added = newCves(8);
    const rows = await Promise.all(added.map((c) => seed(c)));
    reset(spy);
    const second = await run([...old, ...added]);
    expect(second.errors).toEqual([]);
    expect(bound().sort()).toEqual([...added].sort());
    expect(second.upserted).toBe(8);
    expect(sum(spy.batchSizes)).toBe(8);
    for (const id of rows) expect(await exploited(id)).toBe(1);
    expect(Object.keys(await stored())).toHaveLength(1808);
    expect(second.summary).toBe("new=8 changed=0 unchanged=1800 swept=0");
  });

  it("case 2: the same catalog again makes 0 match statements, 0 batches and no KV put of the catalog", async () => {
    const cves = newCves(300);
    await seed(cves[7]);
    await run(cves);
    reset(spy);
    const again = await run(cves);
    expect(again.errors).toEqual([]);
    expect(spy.matchBinds).toEqual([]);
    expect(spy.batchSizes).toEqual([]);
    expect(again.upserted).toBe(0);
    expect(spy.puts[KEV_ENTRIES_KEY] ?? 0).toBe(0);
  });

  it("case 3: batch_size 3 with 8 rows sends batches of 3, 3, 2; a changed entry is processed again", async () => {
    const cves = newCves(8);
    const rows = await Promise.all(cves.map((c) => seed(c)));
    const r = await run(cves, { batch_size: 3 });
    expect(r.upserted).toBe(8);
    expect(spy.batchSizes).toEqual([3, 3, 2]);
    for (const id of rows) expect(await exploited(id)).toBe(1);

    reset(spy);
    const changed = cves[2];
    await run(cves, { batch_size: 3 }, (c) => (c === changed ? { dateAdded: "2026-12-10" } : {}));
    expect(bound()).toEqual([changed]);
    expect((await stored())[changed].dateAdded).toBe("2026-12-10");
  });

  it("case 4: an overload on the first batch attempt is retried and the run ends ok", async () => {
    const cves = newCves(8);
    const rows = await Promise.all(cves.map((c) => seed(c)));
    spy.failBatches = 1;
    const r = await run(cves);
    expect(r.errors).toEqual([]);
    expect(r.upserted).toBe(8);
    expect(spy.batchSizes).toEqual([8, 8]);
    for (const id of rows) expect(await exploited(id)).toBe(1);
  });

  it("case 4b: an overload on every attempt fails the run and keeps the CVEs out of the stored catalog", async () => {
    const cves = newCves(3);
    const rows = await Promise.all(cves.map((c) => seed(c)));
    spy.failAllBatches = true;
    await expect(run(cves, { d1_retry_attempts: 3 })).rejects.toThrow("D1 DB is overloaded");
    expect(spy.batchSizes).toEqual([3, 3, 3]);
    for (const id of rows) expect(await exploited(id)).toBe(0);
    expect(Object.keys(await stored())).toEqual([]);
    reset(spy);
    const next = await run(cves);
    expect(next.upserted).toBe(3);
    for (const id of rows) expect(await exploited(id)).toBe(1);
  });

  it("case 7: the overload matcher and the retry limits", async () => {
    expect(isD1Overload(new Error(OVERLOAD_MESSAGE))).toBe(true);
    expect(isD1Overload(new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window."))).toBe(true);
    expect(isD1Overload(new Error("D1_ERROR: no such table: advisories"))).toBe(false);
    expect(isD1Overload(new Error("D1_ERROR: UNIQUE constraint failed: advisories.id"))).toBe(false);
    expect(isD1Overload(new KevHttpError(503))).toBe(false);
    expect(isD1Overload(new TypeError("x is not a function"))).toBe(false);
    expect(isD1Overload(OVERLOAD_MESSAGE)).toBe(false);
    expect(isD1Overload(new Error("D1 DB is overload"))).toBe(false);

    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    let calls = 0;
    await expect(
      withD1Retry(async () => {
        calls += 1;
        throw new Error("D1_ERROR: no such table: advisories");
      }, { attempts: 5, baseMs: 10, sleep }),
    ).rejects.toThrow("no such table");
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      withD1Retry(async () => {
        calls += 1;
        throw new Error(OVERLOAD_MESSAGE);
      }, { attempts: 4, baseMs: 10, sleep }),
    ).rejects.toThrow("overloaded");
    expect(calls).toBe(4);
    expect(waits).toEqual([10, 20, 40]);

    calls = 0;
    const v = await withD1Retry(async () => {
      calls += 1;
      if (calls < 3) throw new Error(OVERLOAD_MESSAGE);
      return "ok";
    }, { attempts: 5, baseMs: 1, sleep });
    expect(v).toBe("ok");
    expect(calls).toBe(3);
  });

  it("case 8: the sweep flags an advisory stored after its CVE entered the catalog, in bounded windows", async () => {
    const cve = newCve();
    await run([cve]);
    expect(Object.keys(await stored())).toEqual([cve]);
    const id = await seed(cve);
    reset(spy);
    const r = await run([cve]);
    expect(spy.matchBinds).toEqual([]);
    expect(r.upserted).toBe(1);
    expect(spy.batchSizes).toEqual([1]);
    expect(await exploited(id)).toBe(1);
    expect(r.summary).toBe("new=0 changed=0 unchanged=1 swept=1");

    const more = newCves(7);
    await run(more);
    const ids = [];
    for (const c of more) ids.push(await seed(c));
    reset(spy);
    const part = await run(more, { sweep_window: 5 });
    expect(part.upserted).toBe(5);
    expect(part.incomplete).toBe(true);
    expect(spy.batchSizes).toEqual([5]);
    const rest = await run(more, { sweep_window: 5 });
    expect(rest.upserted).toBe(2);
    expect(rest.incomplete).toBe(false);
    for (const x of ids) expect(await exploited(x)).toBe(1);
  });

  it("case 8b: a lost sweep key resets the stored catalog, so the next run re-probes every CVE", async () => {
    const old = newCves(3);
    await run(old);
    expect(Object.keys(await stored()).sort()).toEqual([...old].sort());
    // An advisory of an old CVE that no run flagged (stored while the watermark key was lost).
    const id = await seed(old[1]);
    await env.CURSORS.delete(KEV_SWEEP_KEY);
    expect(Object.keys(await stored())).toHaveLength(3);
    reset(spy);
    const r = await run(old);
    expect(r.errors).toEqual([]);
    expect(bound().sort()).toEqual([...old].sort());
    expect(r.upserted).toBe(1);
    expect(await exploited(id)).toBe(1);
    expect(r.summary).toBe("new=3 changed=0 unchanged=0 swept=0");
    expect(await env.CURSORS.get(KEV_SWEEP_KEY, "json")).not.toBeNull();
  });

  it("case 10: a cap hit keeps the CVEs not done out of the stored catalog, and the next run flags them", async () => {
    const cves = newCves(4);
    const rows = await Promise.all(cves.map((c) => seed(c)));
    const first = await run(cves, { max_updates_per_run: 2 });
    expect(first.upserted).toBe(2);
    expect(first.deferred).toBe(2);
    expect(first.incomplete).toBe(true);
    const kept = Object.keys(await stored());
    expect(kept).toHaveLength(2);
    const flagged = [];
    for (const id of rows) flagged.push(await exploited(id));
    expect(flagged.filter((x) => x === 1)).toHaveLength(2);
    reset(spy);
    const second = await run(cves, { max_updates_per_run: 2 });
    expect(bound().sort()).toEqual(cves.filter((c) => !kept.includes(c)).sort());
    expect(second.upserted).toBe(2);
    expect(second.incomplete).toBe(false);
    for (const id of rows) expect(await exploited(id)).toBe(1);
    expect(Object.keys(await stored()).sort()).toEqual([...cves].sort());
  });

  it("case 9: EXPLAIN on 2,000 rows: the sweep uses a cursor index, byIds the primary key", async () => {
    const insert = env.DB.prepare(
      "INSERT INTO advisories (id, cve_primary, ecosystem, component, published_at, modified_at, doc_json, cursor) VALUES (?, ?, 'npm', 'pkg-fixture', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', '{}', ?)",
    );
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 2000; i++) stmts.push(insert.bind(`tcs110_explain_${i}`, `CVE-2023-${40000 + i}`, 9000000 + i));
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
    await env.DB.prepare("ANALYZE").run();

    const sweep = await env.DB.prepare(`EXPLAIN QUERY PLAN ${KEV_SQL.sweep}`).bind(9000000, 2000).all<{ detail: string }>();
    const sweepPlan = sweep.results.map((r) => r.detail).join("\n");
    expect(sweepPlan).toContain("idx_advisories_exploited_cursor");
    expect(sweepPlan).not.toMatch(/SCAN advisories(?! USING)/);
    expect(sweepPlan).not.toContain("TEMP B-TREE");

    const ids = Array.from({ length: 90 }, (_, i) => `tcs110_explain_${i}`);
    const byIds = await env.DB.prepare(`EXPLAIN QUERY PLAN ${KEV_SQL.byIds(90)}`).bind(...ids).all<{ detail: string }>();
    const byIdsPlan = byIds.results.map((r) => r.detail).join("\n");
    expect(byIdsPlan).toMatch(/sqlite_autoindex_advisories_1|PRIMARY KEY/);
    expect(byIdsPlan).not.toMatch(/SCAN advisories(?! USING)/);
  });
});
