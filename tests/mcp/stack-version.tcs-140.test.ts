import { describe, expect, it } from "vitest";
import { TocsinApi, type FetchLike } from "../../workers/mcp/src/api";
import { stackCheck } from "../../workers/mcp/src/tools";

// TCS-140 item 2: an invalid_version skip from /v1/check reaches the MCP tool
// as unresolved, and the human line says "Not clean". 0 network calls.

const BASE = "https://api-fixture.tocsin.test";

function fake(answer: unknown) {
  const fetchFn: FetchLike = async (input) => {
    expect(new URL(String(input)).pathname).toBe("/v1/check");
    return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return new TocsinApi(BASE, fetchFn);
}

describe("tocsin_stack_check with an invalid version", () => {
  it("answers Not clean and lists the product", async () => {
    const api = fake({
      checked: 0,
      affected: [],
      skipped: [{ dependency: { ecosystem: "product", name: "nginx", version: "not-a-version" }, reason: "invalid_version" }],
      feed_cursor: 9,
    });
    const r = await stackCheck(api, { items: [{ product: "nginx", version: "not-a-version" }] });
    expect(r.isError).toBe(false);
    expect(r.human).toMatch(/^Not clean/);
    expect(r.human).toContain("nginx");
    expect((r.data as { unresolved: unknown[] }).unresolved).toEqual([{ product: "nginx", version: "not-a-version" }]);
  });
});
