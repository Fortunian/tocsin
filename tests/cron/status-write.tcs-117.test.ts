// TCS-117: runIngesters runs a source that failed only with the D1 overload
// error once more at the end of the same tick, after the other sources. Any
// other error is not run again.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KevHttpError } from "../../src/ingest/kev";
import { runIngesters } from "../../src/ingest/registry";
import type { Ingester, RunResult } from "../../src/ingest/types";
import { OVERLOAD_MESSAGE } from "../ingest/d1-spy.tcs-110";

interface Status {
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

const A = "zz-tcs117-a";
const B = "zz-tcs117-b";
const T = new Date("2026-12-12T00:40:00.000Z");

let refused = 0;
let saved: { id: string; enabled: number }[] = [];
let calls: string[] = [];

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

beforeEach(async () => {
  calls = [];
  // The stub ingesters make no fetch; any call is a defect.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  const { results } = await env.DB.prepare("SELECT id, enabled FROM sources").all<{ id: string; enabled: number }>();
  saved = results;
  await env.DB.prepare("UPDATE sources SET enabled = 0").run();
});

afterEach(async () => {
  await env.DB.prepare("DELETE FROM sources WHERE id IN (?, ?)").bind(A, B).run();
  for (const s of saved) await env.DB.prepare("UPDATE sources SET enabled = ? WHERE id = ?").bind(s.enabled, s.id).run();
  vi.mocked(globalThis.fetch).mockRestore();
});

async function addSource(id: string, config: Record<string, unknown> = {}): Promise<void> {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO sources (id, kind, enabled, config_json, last_run_at, last_ok_at, last_error) VALUES (?, 'test', 1, ?, NULL, '2026-12-01T00:00:00.000Z', NULL)",
  )
    .bind(id, JSON.stringify({ d1_retry_base_ms: 1, ...config }))
    .run();
}

async function status(id: string): Promise<Status> {
  const r = await env.DB.prepare("SELECT last_run_at, last_ok_at, last_error FROM sources WHERE id = ?").bind(id).first<Status>();
  if (!r) throw new Error(`no source ${id}`);
  return r;
}

const OK: RunResult = { fetched: 1, upserted: 0, unchanged: 0, errors: [] };

// An ingester that records each call and answers the n-th call with steps[n]
// (the last step repeats). A step is a RunResult to return or an Error to throw.
function stub(id: string, steps: (RunResult | Error)[]): Ingester {
  let n = 0;
  return {
    id,
    async run() {
      calls.push(id);
      const step = steps[Math.min(n, steps.length - 1)];
      n += 1;
      if (step instanceof Error) throw step;
      return step;
    },
  };
}

const count = (id: string) => calls.filter((c) => c === id).length;

describe("runIngesters end-of-tick rerun of a D1 overload (TCS-117)", () => {
  it("A: an overload on the first run and ok on the second: A runs again after B and ends ok", async () => {
    await addSource(A);
    await addSource(B);
    const out = await runIngesters(env, { [A]: stub(A, [new Error(OVERLOAD_MESSAGE), OK]), [B]: stub(B, [OK]) }, () => T);
    expect(calls).toEqual([A, B, A]);
    expect(out.map((o) => [o.source, o.status])).toEqual([
      [A, "ok"],
      [B, "ok"],
    ]);
    const s = await status(A);
    expect(s.last_error).toBeNull();
    expect(s.last_ok_at).toBe(T.toISOString());
    expect(s.last_run_at).toBe(T.toISOString());
  });

  it("B: another D1 error is not run again and ends failed", async () => {
    await addSource(A);
    const out = await runIngesters(env, { [A]: stub(A, [new Error("D1_ERROR: no such table: x"), OK]) }, () => T);
    expect(calls).toEqual([A]);
    expect(out.map((o) => o.status)).toEqual(["failed"]);
    expect((await status(A)).last_error).toContain("no such table");
  });

  it("C: a mixed record-error list runs once; a list of only overload errors runs twice", async () => {
    await addSource(A);
    await addSource(B);
    const mixed: RunResult = { ...OK, errors: [`CVE-1: ${OVERLOAD_MESSAGE}`, "CVE-2: bad record"] };
    const allOverload: RunResult = { ...OK, errors: [`CVE-1: ${OVERLOAD_MESSAGE}`, `CVE-2: ${OVERLOAD_MESSAGE}`] };
    const out = await runIngesters(env, { [A]: stub(A, [mixed, OK]), [B]: stub(B, [allOverload, OK]) }, () => T);
    expect(calls).toEqual([A, B, B]);
    expect(out.map((o) => [o.source, o.status])).toEqual([
      [A, "failed"],
      [B, "ok"],
    ]);
    expect((await status(A)).last_error).toContain("bad record");
    expect((await status(B)).last_error).toBeNull();
  });

  it("D: an overload on every run: exactly 2 calls, ends failed with the overload text", async () => {
    await addSource(A);
    const out = await runIngesters(env, { [A]: stub(A, [new Error(OVERLOAD_MESSAGE)]) }, () => T);
    expect(count(A)).toBe(2);
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe("failed");
    const s = await status(A);
    expect(s.last_error).toContain("D1 DB is overloaded");
    expect(s.last_ok_at).toBe("2026-12-01T00:00:00.000Z");
  });

  it("E: d1_overload_reruns = 0 in config_json turns the rerun off", async () => {
    await addSource(A, { d1_overload_reruns: 0 });
    const out = await runIngesters(env, { [A]: stub(A, [new Error(OVERLOAD_MESSAGE), OK]) }, () => T);
    expect(calls).toEqual([A]);
    expect(out[0].status).toBe("failed");
  });

  it("G: d1_overload_reruns above 1 reruns once; a bad value uses the fallback of 1", async () => {
    await addSource(A, { d1_overload_reruns: 5 });
    await addSource(B, { d1_overload_reruns: -1 });
    await runIngesters(env, { [A]: stub(A, [new Error(OVERLOAD_MESSAGE)]), [B]: stub(B, [new Error(OVERLOAD_MESSAGE)]) }, () => T);
    expect(calls).toEqual([A, B, A, B]);
  });

  it("F: a KevHttpError and a TypeError are not run again", async () => {
    await addSource(A);
    await addSource(B);
    const out = await runIngesters(env, { [A]: stub(A, [new KevHttpError(503), OK]), [B]: stub(B, [new TypeError("x is undefined"), OK]) }, () => T);
    expect(calls).toEqual([A, B]);
    expect(out.map((o) => o.status)).toEqual(["failed", "failed"]);
  });
});
