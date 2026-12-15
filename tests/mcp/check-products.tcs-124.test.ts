import { describe, expect, it } from "vitest";
import { TocsinApi, type FetchLike } from "../../workers/mcp/src/api";
import { check, checkInput } from "../../workers/mcp/src/tools";
import { z } from "zod";

// TCS-124 T10: tocsin_check takes self-hosted products. The Tocsin API is
// faked with an injected fetch: 0 real network calls, no shared state.

const BASE = "https://api-fixture.tocsin.test";

function fakeApi(answer: unknown): { api: TocsinApi; calls: { url: string; method: string; headers: Headers; body: unknown }[] } {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const fetchFn: FetchLike = async (input, init = {}) => {
    calls.push({ url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body });
    return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { api: new TocsinApi(BASE, fetchFn), calls };
}

const EMPTY = { checked: 1, affected: [], skipped: [], feed_cursor: 9 };

describe("tocsin_check products (TCS-124)", () => {
  it("posts the product as a dependency with ecosystem product", async () => {
    const { api, calls } = fakeApi(EMPTY);
    const r = await check(api, { products: [{ name: "nginx", version: "1.25.3" }] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/v1/check`);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0].body))).toEqual({ dependencies: [{ ecosystem: "product", name: "nginx", version: "1.25.3" }] });
    expect(r.isError).toBe(false);
  });

  it("sends products and runtimes in one JSON POST", async () => {
    const { api, calls } = fakeApi({ ...EMPTY, checked: 2 });
    await check(api, { runtimes: { node: "24.22.0" }, products: [{ name: "postgres", version: "16.1" }] });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].body))).toEqual({
      dependencies: [{ ecosystem: "product", name: "postgres", version: "16.1" }],
      runtimes: { node: "24.22.0" },
    });
  });

  it("reports an unknown_product skip as skipped, never as clean", async () => {
    const skipped = [{ dependency: { ecosystem: "product", name: "nginx-ui", version: "1.0" }, reason: "unknown_product" }];
    const { api } = fakeApi({ checked: 0, affected: [], skipped, feed_cursor: 9 });
    const r = await check(api, { products: [{ name: "nginx-ui", version: "1.0" }] });
    expect(r.human).toContain("1 skipped");
  });

  it("the input schema accepts products with no count cap of its own (the API's check.max_body_bytes is the cap)", async () => {
    const schema = z.object(checkInput);
    expect(schema.safeParse({ products: [{ name: "nginx", version: "1.25.3" }] }).success).toBe(true);
    expect(schema.safeParse({ products: [{ name: "", version: "1" }] }).success).toBe(false);
    const many = Array.from({ length: 101 }, (_, i) => ({ name: `p${i}`, version: "1" }));
    expect(schema.safeParse({ products: many }).success).toBe(true);
    const { api, calls } = fakeApi({ ...EMPTY, checked: 101 });
    await check(api, { products: many });
    expect(JSON.parse(String(calls[0].body)).dependencies).toHaveLength(101);
  });
});
