import { describe, expect, it } from "vitest";
import { TocsinApi, type FetchLike } from "../../workers/mcp/src/api";
import { stackCheck } from "../../workers/mcp/src/tools";

// TCS-125: tocsin_stack_check against a fake /v1/check. 0 network calls.

const BASE = "https://api-fixture.tocsin.test";
const AFFECTED = [{ dependency: { ecosystem: "product", name: "f5:nginx", version: "1.25.3" }, advisory_id: "tcs_A", severity: "high", action: "Upgrade nginx to 1.25.4." }];

function fake(answer: unknown, status = 200) {
  const bodies: unknown[] = [];
  const fetchFn: FetchLike = async (input, init = {}) => {
    expect(new URL(String(input)).pathname).toBe("/v1/check");
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(answer), { status, headers: { "Content-Type": "application/json" } });
  };
  return { api: new TocsinApi(BASE, fetchFn), bodies };
}

describe("tocsin_stack_check", () => {
  it("answers the route's affected items and the unresolved products", async () => {
    const { api, bodies } = fake({ checked: 1, affected: AFFECTED, skipped: [{ dependency: { ecosystem: "product", name: "nope", version: "1" }, reason: "unknown_product" }], feed_cursor: 9 });
    const r = await stackCheck(api, { items: [{ product: "nginx", version: "1.25.3" }, { product: "nope", version: "1" }] });
    expect(bodies).toEqual([{ dependencies: [{ ecosystem: "product", name: "nginx", version: "1.25.3" }, { ecosystem: "product", name: "nope", version: "1" }] }]);
    expect(r.isError).toBe(false);
    const data = r.data as { affected: unknown[]; unresolved: unknown[] };
    expect(data.affected).toEqual(AFFECTED);
    expect(data.unresolved).toEqual([{ product: "nope", version: "1" }]);
    expect(r.human).toContain("1 unresolved");
  });

  it("unresolved only is never called clean", async () => {
    const { api } = fake({ checked: 0, affected: [], skipped: [{ dependency: { ecosystem: "product", name: "nope", version: "1" }, reason: "unknown_product" }], feed_cursor: 9 });
    const r = await stackCheck(api, { items: [{ product: "nope", version: "1" }] });
    expect(r.human).not.toMatch(/^No known advisory/);
    expect(r.human).toContain("unresolved");
  });

  it("an API error is a tool error", async () => {
    const { api } = fake({ error: "boom" }, 500);
    const r = await stackCheck(api, { items: [{ product: "nginx", version: "1" }] });
    expect(r.isError).toBe(true);
  });
});
