import { describe, expect, it } from "vitest";
import { TocsinApi, type FetchLike } from "../../workers/mcp/src/api";
import { stackCheck } from "../../workers/mcp/src/tools";

// TCS-138: a product with no imported history comes back from /v1/check as a
// `partial_coverage` skip. tocsin_stack_check must never call that clean: it
// says "Not clean" and names the product as not checked. Fake /v1/check, 0
// network calls.

const BASE = "https://api-fixture.tocsin.test";
const SINCE = "2026-12-15T03:26:44.333Z";
const ANSWER = {
  checked: 1,
  affected: [],
  skipped: [{ dependency: { ecosystem: "product", name: "f5:nginx", version: "1.20.0" }, reason: "partial_coverage", since: SINCE }],
  feed_cursor: 7,
  coverage: [{ ecosystem: "product", product: "f5:nginx", since: SINCE, complete: false }],
};

function fake(answer: unknown) {
  let calls = 0;
  const fetchFn: FetchLike = async (input) => {
    calls += 1;
    expect(new URL(String(input)).pathname).toBe("/v1/check");
    return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { api: new TocsinApi(BASE, fetchFn), calls: () => calls };
}

describe("tocsin_stack_check: partial product coverage (TCS-138)", () => {
  it("0 affected and 1 partial_coverage skip is Not clean and names the product as not checked", async () => {
    const { api, calls } = fake(ANSWER);
    const r = await stackCheck(api, { items: [{ product: "nginx", version: "1.20.0" }] });
    expect(calls()).toBe(1);
    expect(r.isError).toBe(false);
    expect(r.human).toMatch(/^Not clean/);
    expect(r.human).not.toMatch(/^No known advisory/);
    expect(r.human).toContain("not checked: f5:nginx");
    const data = r.data as { affected: unknown[]; unresolved: { product: string; version: string }[] };
    expect(data.affected).toEqual([]);
    expect(data.unresolved).toEqual([{ product: "f5:nginx", version: "1.20.0" }]);
  });
});
