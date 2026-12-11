import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KEV_SQL, KEV_STATE_KEY, kev } from "../../src/ingest/kev";
import type { AdvisoryInput, IngestContext } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import kevFeed from "../fixtures/kev/feed.json";
import { D1_OVERLOAD_MESSAGE, flakyD1, overload, type D1Call } from "./d1-flaky.tcs-110";
import { createKevFake, FAKE_KEV_URL } from "./enrich-fake.tcs-7";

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
// Each test starts with no stored catalog, so no test depends on another's runs.
beforeEach(async () => {
  await env.CURSORS.delete(KEV_STATE_KEY);
});

// This file's own CVE range (CVE-2026-91xxxxx): no other file uses it.
let cveSeq = 9100000;
function newCves(n: number): string[] {
  return Array.from({ length: n }, () => `CVE-2026-${++cveSeq}`);
}

let seq = 0;
async function seed(cve: string, exploited = false): Promise<string> {
  seq += 1;
  const sourceId = `GHSA-fixture-tcs110-kev-${seq}`;
  const doc: AdvisoryInput = {
    cve_ids: [cve],
    ecosystem: "npm",
    component: `fixture-tcs110-${seq}`,
    affected: [{ introduced: "0", fixed: "1.0.1" }],
    fixed_versions: ["1.0.1"],
    severity: { score: 9.8, label: "critical" },
    exploited,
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

async function flags(ids: string[]): Promise<{ exploited: number; exploited_at: string | null }[]> {
  const out = [];
  for (const id of ids) {
    const r = await env.DB.prepare("SELECT exploited, exploited_at FROM advisories WHERE id = ?").bind(id).first<{ exploited: number; exploited_at: string | null }>();
    if (!r) throw new Error(`no row ${id}`);
    out.push(r);
  }
  return out;
}

function feed(cves: string[], patch: Record<string, Record<string, unknown>> = {}): unknown {
  const entry = kevFeed.vulnerabilities[1];
  return { ...kevFeed, count: cves.length, vulnerabilities: cves.map((c) => ({ ...entry, cveID: c, ...(patch[c] ?? {}) })) };
}

interface State {
  v: number;
  advisory_after: number;
  entries: Record<string, string>;
}
async function state(): Promise<State | null> {
  return (await env.CURSORS.get(KEV_STATE_KEY, "json")) as State | null;
}

const NOW = "2026-12-11T21:00:00.000Z";
function ctx(body: unknown, opts: { db?: D1Database; config?: Record<string, unknown>; waits?: number[] } = {}): IngestContext {
  const waits = opts.waits ?? [];
  return {
    env: opts.db ? { ...env, DB: opts.db } : env,
    source: { id: "kev", kind: "kev", config: { feed_url: FAKE_KEV_URL, ...opts.config } },
    now: () => new Date(NOW),
    fetch: createKevFake({ body }).fetch,
    sleep: async (ms: number) => void waits.push(ms),
  };
}

const isUpdate = (sql: string) => sql.startsWith("UPDATE advisories SET exploited = 1");
const updates = (calls: D1Call[]) => calls.filter((c) => c.kind === "batch").flatMap((c) => c.sql.filter(isUpdate)).length;
const matchSelects = (calls: D1Call[]) => calls.filter((c) => c.kind !== "batch" && /WHERE cve_primary IN \(/.test(c.sql[0])).length;
const batchSizes = (calls: D1Call[]) => calls.filter((c) => c.kind === "batch").map((c) => c.sql.length);

describe("kev ingester, TCS-110: diff against the stored catalog, bounded and retried writes", () => {
  it("1,800 stored + 8 added writes for 8 entries only", async () => {
    const old = newCves(1800);
    const added = newCves(8);
    const first = await kev.run(ctx(feed(old)));
    expect(first.errors).toEqual([]);
    expect(Object.keys((await state())!.entries)).toHaveLength(1800);

    const newRows: string[] = [];
    for (const c of added) newRows.push(await seed(c));
    for (const c of old.slice(0, 5)) await seed(c, true);

    const { db, calls } = flakyD1(env.DB);
    const result = await kev.run(ctx(feed([...old, ...added]), { db }));
    expect(result).toMatchObject({ fetched: 1, upserted: 8, errors: [], deferred: 0, incomplete: false });
    expect(updates(calls)).toBe(8);
    expect(matchSelects(calls)).toBeLessThanOrEqual(1);
    for (const f of await flags(newRows)) expect(f).toEqual({ exploited: 1, exploited_at: NOW });
    const s = await state();
    expect(Object.keys(s!.entries)).toHaveLength(1808);
    for (const c of added) expect(s!.entries[c]).toMatch(/^[0-9a-f]{16}$/);
    expect(result.summary).toBe("kev: added=8 changed=0 removed=0 late=0 written=8 deferred=0");
  });

  it("a changed entry writes no advisory and updates its fingerprint", async () => {
    const cves = newCves(3);
    await kev.run(ctx(feed(cves)));
    const before = { ...(await state())!.entries };
    const { db, calls } = flakyD1(env.DB);
    const result = await kev.run(ctx(feed(cves, { [cves[1]]: { dateAdded: "2026-12-10" } }), { db }));
    expect(result).toMatchObject({ upserted: 0, errors: [] });
    expect(updates(calls)).toBe(0);
    expect(matchSelects(calls)).toBe(0);
    const after = (await state())!.entries;
    expect(after[cves[1]]).toMatch(/^[0-9a-f]{16}$/);
    expect(after[cves[1]]).not.toBe(before[cves[1]]);
    expect(after[cves[0]]).toBe(before[cves[0]]);
    expect(after[cves[2]]).toBe(before[cves[2]]);
    expect(result.summary).toContain("changed=1");
  });

  it("writes go in chunks of write_chunk", async () => {
    const cves = newCves(8);
    for (const c of cves) await seed(c);
    const { db, calls } = flakyD1(env.DB);
    const result = await kev.run(ctx(feed(cves), { db, config: { write_chunk: 3 } }));
    expect(result.upserted).toBe(8);
    expect(batchSizes(calls)).toEqual([3, 3, 2]);
  });

  it("a D1 overload on the first attempt of a chunk is retried and the run ends ok", async () => {
    const cves = newCves(4);
    const rows: string[] = [];
    for (const c of cves) rows.push(await seed(c));
    const { db, calls } = flakyD1(env.DB, (c) => (c.kind === "batch" && c.n === 1 ? overload() : null));
    const waits: number[] = [];
    const result = await kev.run(ctx(feed(cves), { db, waits, config: { retry_base_ms: 1500 } }));
    expect(result).toMatchObject({ upserted: 4, errors: [] });
    expect(batchSizes(calls)).toEqual([4, 4]);
    expect(waits).toEqual([1500]);
    for (const f of await flags(rows)) expect(f.exploited).toBe(1);
    expect(Object.keys((await state())!.entries).sort()).toEqual(cves);
  });

  it("a D1 overload on a read is retried too", async () => {
    const cves = newCves(2);
    const rows = [await seed(cves[0]), await seed(cves[1])];
    const { db } = flakyD1(env.DB, (c) => (c.kind === "all" && c.n === 1 ? overload() : null));
    const waits: number[] = [];
    const result = await kev.run(ctx(feed(cves), { db, waits, config: { retry_base_ms: 7 } }));
    expect(result).toMatchObject({ upserted: 2, errors: [] });
    expect(waits).toEqual([7]);
    for (const f of await flags(rows)) expect(f.exploited).toBe(1);
  });

  it("a non-overload D1 error is not retried", async () => {
    const cves = newCves(2);
    for (const c of cves) await seed(c);
    const { db, calls } = flakyD1(env.DB, (c) => (c.kind === "batch" ? new Error("D1_ERROR: UNIQUE constraint failed: advisories.id") : null));
    const waits: number[] = [];
    await expect(kev.run(ctx(feed(cves), { db, waits }))).rejects.toThrow("UNIQUE constraint failed");
    expect(batchSizes(calls)).toEqual([2]);
    expect(waits).toEqual([]);
  });

  it("a run that fails on every retry throws and the next run flags the rows", async () => {
    const cves = newCves(3);
    const rows: string[] = [];
    for (const c of cves) rows.push(await seed(c));
    const broken = flakyD1(env.DB, (c) => (c.kind === "batch" ? overload() : null));
    const waits: number[] = [];
    await expect(kev.run(ctx(feed(cves), { db: broken.db, waits, config: { retry_attempts: 3, retry_base_ms: 10 } }))).rejects.toThrow(D1_OVERLOAD_MESSAGE);
    expect(batchSizes(broken.calls)).toEqual([3, 3, 3]);
    expect(waits).toEqual([10, 20]);
    for (const f of await flags(rows)) expect(f.exploited).toBe(0);
    const s = await state();
    for (const c of cves) expect(s?.entries[c]).toBeUndefined();

    const result = await kev.run(ctx(feed(cves)));
    expect(result).toMatchObject({ upserted: 3, errors: [] });
    for (const f of await flags(rows)) expect(f.exploited).toBe(1);
  });

  it("an advisory ingested after its CVE entered KEV is flagged by the late scan", async () => {
    const [x] = newCves(1);
    await kev.run(ctx(feed([x])));
    expect((await state())!.entries[x]).toBeDefined();
    const row = await seed(x);
    const { db, calls } = flakyD1(env.DB);
    const second = await kev.run(ctx(feed([x]), { db }));
    expect(second.upserted).toBe(1);
    expect(matchSelects(calls)).toBe(0);
    expect(second.summary).toContain("late=1");
    expect((await flags([row]))[0].exploited).toBe(1);
    const third = await kev.run(ctx(feed([x])));
    expect(third.upserted).toBe(0);
  });

  it("budget: a CVE with more hits than the budget is finished over two runs", async () => {
    const [x] = newCves(1);
    const rows = [await seed(x), await seed(x), await seed(x)];
    const first = await kev.run(ctx(feed([x]), { config: { max_updates_per_run: 2 } }));
    expect(first).toMatchObject({ upserted: 2, deferred: 1, incomplete: true });
    expect((await state())!.entries[x]).toBeUndefined();
    const second = await kev.run(ctx(feed([x]), { config: { max_updates_per_run: 2 } }));
    expect(second).toMatchObject({ upserted: 1, deferred: 0, incomplete: false });
    expect((await state())!.entries[x]).toBeDefined();
    for (const f of await flags(rows)) expect(f.exploited).toBe(1);
  });

  it("budget on the late scan: deferred late hits are kept for the next run", async () => {
    const [x] = newCves(1);
    await kev.run(ctx(feed([x])));
    const rows = [await seed(x), await seed(x), await seed(x)];
    const first = await kev.run(ctx(feed([x]), { config: { max_updates_per_run: 1 } }));
    expect(first).toMatchObject({ upserted: 1, deferred: 2, incomplete: true });
    const second = await kev.run(ctx(feed([x]), { config: { max_updates_per_run: 1 } }));
    expect(second).toMatchObject({ upserted: 1, deferred: 1 });
    const third = await kev.run(ctx(feed([x]), { config: { max_updates_per_run: 1 } }));
    expect(third).toMatchObject({ upserted: 1, deferred: 0, incomplete: false });
    for (const f of await flags(rows)) expect(f.exploited).toBe(1);
  });

  it("a removed catalog entry never clears exploited", async () => {
    const [x, y] = newCves(2);
    const row = await seed(x);
    await kev.run(ctx(feed([x, y])));
    expect((await flags([row]))[0].exploited).toBe(1);
    const result = await kev.run(ctx(feed([y])));
    expect(result.summary).toContain("removed=1");
    expect((await flags([row]))[0].exploited).toBe(1);
    expect((await state())!.entries[x]).toBeUndefined();
  });

  it("a bad kev:state value is treated as empty", async () => {
    const [x] = newCves(1);
    const row = await seed(x);
    await env.CURSORS.put(KEV_STATE_KEY, "{");
    const result = await kev.run(ctx(feed([x])));
    expect(result).toMatchObject({ upserted: 1, errors: [] });
    expect((await flags([row]))[0].exploited).toBe(1);
    const s = await state();
    expect(s!.v).toBe(1);
    expect(s!.entries[x]).toBeDefined();
  });

  it("EXPLAIN on 2,000 seeded rows: the late scan uses idx_advisories_exploited_cursor and the doc read uses the PK", async () => {
    const insert = env.DB.prepare(
      "INSERT INTO advisories (id, cve_primary, ecosystem, component, published_at, modified_at, doc_json, cursor) VALUES (?, ?, 'npm', 'pkg-fixture', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', '{}', ?)",
    );
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 2000; i++) stmts.push(insert.bind(`tcs110_explain_${i}`, `CVE-2023-${40000 + i}`, 9_000_000 + i));
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
    await env.DB.prepare("ANALYZE").run();
    const late = await env.DB.prepare(`EXPLAIN QUERY PLAN ${KEV_SQL.late}`).bind(9_000_100, 2000).all<{ detail: string }>();
    const latePlan = late.results.map((r) => r.detail).join("\n");
    expect(latePlan).toContain("idx_advisories_exploited_cursor");
    expect(latePlan).not.toMatch(/SCAN advisories(?! USING)/);
    const ids = Array.from({ length: 25 }, (_, i) => `tcs110_explain_${i}`);
    const docs = await env.DB.prepare(`EXPLAIN QUERY PLAN ${KEV_SQL.docs(25)}`).bind(...ids).all<{ detail: string }>();
    const docsPlan = docs.results.map((r) => r.detail).join("\n");
    expect(docsPlan).toMatch(/USING INDEX sqlite_autoindex_advisories_1|USING PRIMARY KEY/);
    expect(docsPlan).not.toMatch(/SCAN advisories(?! USING)/);
    const match = await env.DB.prepare(`EXPLAIN QUERY PLAN ${KEV_SQL.match(90)}`).bind(...Array.from({ length: 90 }, (_, i) => `CVE-2023-${40000 + i}`)).all<{ detail: string }>();
    expect(match.results.map((r) => r.detail).join("\n")).toContain("idx_advisories_cve_primary");
  });
});
