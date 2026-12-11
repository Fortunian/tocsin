import { describe, expect, it } from "vitest";
import { D1_RETRY_DEFAULTS, isD1Overload, withD1Retry } from "../../src/ingest/d1-retry";

// The decision rule: only a D1 overload is retried (TCS-110 plan, Failure modes).
const RETRY: [string, unknown][] = [
  ["the live /v1/status error", new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.")],
  ["the queued variant", new Error("Error: D1 DB is overloaded. Requests queued for too long.")],
  ["the window text with no prefix", new Error("Too many resources consumed within a 10 second window")],
];
const NO_RETRY: [string, unknown][] = [
  ["a UNIQUE constraint", new Error("D1_ERROR: UNIQUE constraint failed: advisories.id")],
  ["a missing table", new Error("D1_ERROR: no such table: advisories")],
  ["too many SQL variables", new Error("D1_ERROR: too many SQL variables")],
  ["a feed HTTP error", new Error("KEV feed HTTP 500")],
  ["a near miss without 'D1 DB is'", new Error("D1_ERROR: overloaded")],
  ["a thrown string", "timeout"],
];

function recorder(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return { waits, sleep: async (ms) => void waits.push(ms) };
}

describe("isD1Overload", () => {
  for (const [name, err] of RETRY) it(`retries: ${name}`, () => expect(isD1Overload(err)).toBe(true));
  for (const [name, err] of NO_RETRY) it(`does not retry: ${name}`, () => expect(isD1Overload(err)).toBe(false));
});

describe("withD1Retry", () => {
  it("the defaults are 4 calls and a 2000 ms first wait (longer than D1's 10 s window in total)", () => {
    expect(D1_RETRY_DEFAULTS).toEqual({ attempts: 4, baseMs: 2000 });
    expect(2000 + 4000 + 8000).toBeGreaterThan(10_000);
  });

  it("an overload on every call: 4 calls, waits [b, 2b, 4b], then the last error is thrown unchanged", async () => {
    const r = recorder();
    let calls = 0;
    const last = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    await expect(
      withD1Retry(
        async () => {
          calls += 1;
          throw last;
        },
        { attempts: 4, baseMs: 50, sleep: r.sleep },
      ),
    ).rejects.toBe(last);
    expect(calls).toBe(4);
    expect(r.waits).toEqual([50, 100, 200]);
  });

  it("an overload once, then a value: the value is returned after one wait", async () => {
    const r = recorder();
    let calls = 0;
    const v = await withD1Retry(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("D1 DB is overloaded. Requests queued for too long.");
        return 7;
      },
      { attempts: 4, baseMs: 10, sleep: r.sleep },
    );
    expect(v).toBe(7);
    expect(calls).toBe(2);
    expect(r.waits).toEqual([10]);
  });

  for (const [name, err] of NO_RETRY) {
    it(`a non-overload error is thrown at once: ${name}`, async () => {
      const r = recorder();
      let calls = 0;
      await expect(
        withD1Retry(
          async () => {
            calls += 1;
            throw err;
          },
          { attempts: 4, baseMs: 10, sleep: r.sleep },
        ),
      ).rejects.toBe(err);
      expect(calls).toBe(1);
      expect(r.waits).toEqual([]);
    });
  }

  it("attempts 1 never waits", async () => {
    const r = recorder();
    await expect(withD1Retry(async () => Promise.reject(new Error("D1 DB is overloaded")), { attempts: 1, baseMs: 10, sleep: r.sleep })).rejects.toThrow(
      "D1 DB is overloaded",
    );
    expect(r.waits).toEqual([]);
  });
});
