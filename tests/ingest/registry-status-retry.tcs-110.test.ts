import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KEV_STATE_KEY } from "../../src/ingest/kev";
import { defaultRegistry, runIngesters } from "../../src/ingest/registry";
import type { AdvisoryInput, Ingester, RunResult } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import kevFeed from "../fixtures/kev/feed.json";
import { D1_OVERLOAD_MESSAGE, flakyD1, overload } from "./d1-flaky.tcs-110";
import { createKevFake, FAKE_KEV_URL } from "./enrich-fake.tcs-7";

interface SourceStatus {
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

const OK: RunResult = { fetched: 1, upserted: 0, unchanged: 0, errors: [] };
// retry_base_ms 1: real waits of 1, 2, 4 ms, so the file stays fast.
const FAST = JSON.stringify({ retry_base_ms: 1 });

let seq = 0;
function uniq(tag: string): string {
  seq += 1;
  return `tcs110-${tag}-${seq}`;
}

async function onlyEnabled(rows: Record<string, string>): Promise<void> {
  await env.DB.prepare("UPDATE sources SET enabled = 0").run();
  for (const [id, config] of Object.entries(rows)) {
    await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, 'test', 1, ?) ON CONFLICT (id) DO UPDATE SET enabled = 1, config_json = excluded.config_json")
      .bind(id, config)
      .run();
  }
}

async function status(id: string): Promise<SourceStatus> {
  const r = await env.DB.prepare("SELECT last_run_at, last_ok_at, last_error FROM sources WHERE id = ?").bind(id).first<SourceStatus>();
  if (!r) throw new Error(`no source ${id}`);
  return r;
}

function stub(id: string, impl: () => Promise<RunResult>): Ingester & { calls: number } {
  const ing = {
    id,
    calls: 0,
    async run() {
      ing.calls += 1;
      return impl();
    },
  };
  return ing;
}

const isStatusWrite = (sql: string) => sql.startsWith("UPDATE sources SET last_run_at");
let logs: string[] = [];
let kevFetch: typeof fetch = async (input) => {
  throw new Error(`real network call refused: ${String(input)}`);
};

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
  // The registry calls the global fetch. Only the KEV fake answers; anything else throws.
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => kevFetch(input, init));
});
afterAll(() => {
  vi.restoreAllMocks();
});

describe("runIngesters, TCS-110: the status write is retried on a D1 overload", () => {
  it("a status write that hits the overload once is retried and last_run_at is set", async () => {
    const id = uniq("once");
    await onlyEnabled({ [id]: FAST });
    const { db, calls } = flakyD1(env.DB, (c) => (isStatusWrite(c.sql[0]) && c.n === 1 ? overload() : null));
    const at = new Date("2026-12-11T21:10:00.000Z");
    const out = await runIngesters({ ...env, DB: db }, { [id]: stub(id, async () => OK) }, () => at);
    expect(out).toMatchObject([{ source: id, status: "ok" }]);
    expect(calls.filter((c) => isStatusWrite(c.sql[0]))).toHaveLength(2);
    expect(await status(id)).toEqual({ last_run_at: at.toISOString(), last_ok_at: at.toISOString(), last_error: null });
  });

  it("a run that fails on every retry leaves last_error set, and the next scheduled run executes", async () => {
    const id = uniq("fail");
    await onlyEnabled({ [id]: FAST });
    let broken = true;
    const ing = stub(id, async () => {
      if (broken) throw new Error(D1_OVERLOAD_MESSAGE);
      return OK;
    });
    const t1 = new Date("2026-12-11T21:10:00.000Z");
    await runIngesters(env, { [id]: ing }, () => t1);
    const s1 = await status(id);
    expect(s1.last_run_at).toBe(t1.toISOString());
    expect(s1.last_ok_at).toBeNull();
    expect(s1.last_error).toContain("D1 DB is overloaded");

    broken = false;
    const t2 = new Date("2026-12-11T21:20:00.000Z");
    await runIngesters(env, { [id]: ing }, () => t2);
    expect(ing.calls).toBe(2);
    expect(await status(id)).toEqual({ last_run_at: t2.toISOString(), last_ok_at: t2.toISOString(), last_error: null });
  });

  it("a status write that fails every retry is logged and the next source still runs", async () => {
    const a = uniq("a-down");
    const b = uniq("b-up");
    expect(a < b).toBe(true);
    await onlyEnabled({ [a]: JSON.stringify({ retry_attempts: 2, retry_base_ms: 1 }), [b]: FAST });
    const { db, calls } = flakyD1(env.DB, (c) => (isStatusWrite(c.sql[0]) && c.n <= 2 ? overload() : null));
    const ia = stub(a, async () => OK);
    const ib = stub(b, async () => OK);
    logs = [];
    const at = new Date("2026-12-11T21:30:00.000Z");
    await runIngesters({ ...env, DB: db }, { [a]: ia, [b]: ib }, () => at);
    expect([ia.calls, ib.calls]).toEqual([1, 1]);
    // a: 2 attempts, both lost. b: 1 attempt, written.
    expect(calls.filter((c) => isStatusWrite(c.sql[0]))).toHaveLength(3);
    expect((await status(a)).last_run_at).toBeNull();
    expect((await status(b)).last_ok_at).toBe(at.toISOString());
    const lost = logs.map((l) => JSON.parse(l) as { source?: string; status?: string; error?: string }).find((l) => l.status === "status_write_failed");
    expect(lost).toMatchObject({ source: a });
    expect(lost!.error).toContain("D1 DB is overloaded");
  });

  it("a config_json that does not parse still gets the default retry for its status write", async () => {
    const id = uniq("badcfg");
    await onlyEnabled({ [id]: "{" });
    const { db, calls } = flakyD1(env.DB, (c) => (isStatusWrite(c.sql[0]) && c.n === 1 ? overload() : null));
    const at = new Date("2026-12-11T21:40:00.000Z");
    const out = await runIngesters({ ...env, DB: db }, { [id]: stub(id, async () => OK) }, () => at);
    // The bad config fails the run, as before; the MARK_FAILED write is still retried (default 2 s first wait).
    expect(out[0].status).toBe("failed");
    expect(calls.filter((c) => isStatusWrite(c.sql[0]))).toHaveLength(2);
    expect((await status(id)).last_run_at).toBe(at.toISOString());
  }, 20_000);

  it("the real kev ingester through the registry: an overload on the first write batch is retried and kev ends ok", async () => {
    await env.CURSORS.delete(KEV_STATE_KEY);
    await onlyEnabled({ kev: JSON.stringify({ feed_url: FAKE_KEV_URL, retry_base_ms: 1 }) });
    const cve = "CVE-2021-44228";
    const sourceId = uniq("ghsa");
    await upsertAdvisory(env.DB, seedDoc(sourceId, cve), { source: "osv", source_id: sourceId });
    const seeded = await env.DB.prepare("SELECT advisory_id FROM advisory_sources WHERE source = 'osv' AND source_id = ?").bind(sourceId).first<{ advisory_id: string }>();
    const fake = createKevFake({ body: kevFeed });
    kevFetch = fake.fetch;
    const { db, calls } = flakyD1(env.DB, (c) => (c.kind === "batch" && c.n === 1 ? overload() : null));
    const at = new Date("2026-12-11T21:50:00.000Z");
    const out = await runIngesters({ ...env, DB: db }, { kev: defaultRegistry.kev }, () => at);
    expect(out).toMatchObject([{ source: "kev", status: "ok", result: { upserted: 1, errors: [] } }]);
    expect(fake.calls).toEqual([FAKE_KEV_URL]);
    expect(calls.filter((c) => c.kind === "batch")).toHaveLength(2);
    expect(await status("kev")).toEqual({ last_run_at: at.toISOString(), last_ok_at: at.toISOString(), last_error: null });
    const row = await env.DB.prepare("SELECT exploited FROM advisories WHERE id = ?").bind(seeded!.advisory_id).first<{ exploited: number }>();
    expect(row!.exploited).toBe(1);
  });
});

function seedDoc(id: string, cve: string): AdvisoryInput {
  return {
    cve_ids: [cve],
    ecosystem: "npm",
    component: "pkg-fixture",
    affected: [{ introduced: "0", fixed: "1.0.1" }],
    fixed_versions: ["1.0.1"],
    severity: { score: 9.8, label: "critical" },
    exploited: false,
    published_at: "2026-10-20T00:00:00Z",
    modified_at: "2026-10-20T00:00:00Z",
    summary: "Fixture advisory.",
    action: "Upgrade to 1.0.1 or later.",
    references: [`https://osv.dev/vulnerability/${id}`],
    sources: [{ source: "osv", source_id: id, url: `https://osv.dev/vulnerability/${id}` }],
  };
}
