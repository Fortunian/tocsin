import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { runIngesters } from "../../src/ingest/registry";
import type { Ingester, RunResult } from "../../src/ingest/types";

// TCS-113: sources.last_warning holds only the warnings of the latest run,
// through the production runIngesters status write. Each case uses its own
// stub source id.
const T1 = new Date("2026-12-11T10:00:00Z");
const T2 = new Date("2026-12-11T11:00:00Z");

interface Row {
  last_ok_at: string | null;
  last_error: string | null;
  last_warning: string | null;
}

let seq = 0;
const uniq = (tag: string) => `tcs113-${tag}-${++seq}`;

async function onlyStub(id: string): Promise<void> {
  await env.DB.prepare("UPDATE sources SET enabled = 0").run();
  await env.DB.prepare("INSERT INTO sources (id, kind, enabled, config_json) VALUES (?, 'test', 1, '{}')").bind(id).run();
}

async function row(id: string): Promise<Row> {
  const r = await env.DB.prepare("SELECT last_ok_at, last_error, last_warning FROM sources WHERE id = ?").bind(id).first<Row>();
  if (!r) throw new Error(`no source ${id}`);
  return r;
}

const stub = (id: string, run: () => Promise<RunResult>): Record<string, Ingester> => ({ [id]: { id, run } });
const result = (errors: string[], warnings?: string[]): RunResult => ({ fetched: 0, upserted: 0, unchanged: 0, errors, ...(warnings ? { warnings } : {}) });

let logSpy: MockInstance;
beforeAll(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(async () => {
  logSpy.mockRestore();
  await env.DB.prepare("UPDATE sources SET enabled = 1").run();
});

describe("last_warning is the latest run's warnings only", () => {
  it("(a) a run with a warning, then a run with none: last_warning is null", async () => {
    const id = uniq("clean");
    await onlyStub(id);
    await runIngesters(env, stub(id, async () => result([], ["fixture: warn a"])), () => T1);
    expect((await row(id)).last_warning).toBe("fixture: warn a");
    await runIngesters(env, stub(id, async () => result([])), () => T2);
    const r = await row(id);
    expect(r.last_warning).toBeNull();
    expect(r.last_ok_at).toBe(T2.toISOString());
  });

  it("(a2) an empty warnings array also clears it", async () => {
    const id = uniq("empty");
    await onlyStub(id);
    await runIngesters(env, stub(id, async () => result([], ["fixture: warn a2"])), () => T1);
    await runIngesters(env, stub(id, async () => result([], [])), () => T2);
    expect((await row(id)).last_warning).toBeNull();
  });

  it("(b) warning A, then warning B: only B is stored", async () => {
    const id = uniq("ab");
    await onlyStub(id);
    await runIngesters(env, stub(id, async () => result([], ["fixture: warn A"])), () => T1);
    await runIngesters(env, stub(id, async () => result([], ["fixture: warn B"])), () => T2);
    expect((await row(id)).last_warning).toBe("fixture: warn B");
  });

  it("(c) a warning run, then a failed run with errors and no warnings: last_warning null, last_error set", async () => {
    const id = uniq("failed");
    await onlyStub(id);
    await runIngesters(env, stub(id, async () => result([], ["fixture: warn c"])), () => T1);
    const out = await runIngesters(env, stub(id, async () => result(["fixture: bad record"])), () => T2);
    expect(out).toEqual([expect.objectContaining({ source: id, status: "failed" })]);
    const r = await row(id);
    expect(r.last_warning).toBeNull();
    expect(r.last_error).toContain("fixture: bad record");
  });

  it("(d) a warning run, then a thrown run: last_warning null, last_error carries the throw", async () => {
    const id = uniq("thrown");
    await onlyStub(id);
    await runIngesters(env, stub(id, async () => result([], ["fixture: warn d"])), () => T1);
    await runIngesters(
      env,
      stub(id, async () => {
        throw new Error("fixture: run threw");
      }),
      () => T2,
    );
    const r = await row(id);
    expect(r.last_warning).toBeNull();
    expect(r.last_error).toBe("Error: fixture: run threw");
  });
});
