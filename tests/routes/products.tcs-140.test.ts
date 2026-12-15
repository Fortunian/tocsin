import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// TCS-140 item 7: GET /v1/products?q= is behind the per-IP feed rate limit
// (settings.feed.anon_rate_per_minute), the same middleware as /v1/events.
// Through the production entry (src/index.ts). The clock is pinned so a burst
// never crosses a minute window. Each test uses its own client IPs.
const PINNED = Date.UTC(2026, 11, 15, 2, 0, 10); // 10 s into a minute window

const get = (ip: string) => exports.default.fetch("https://tocsin.test/v1/products?q=ng", { headers: { "CF-Connecting-IP": ip } });

async function setLimit(value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('feed.anon_rate_per_minute', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(value)
    .run();
}

describe("rate limit on GET /v1/products (TCS-140)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(PINNED);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the third request in a minute from one IP answers 429 with Retry-After; another IP answers 200", async () => {
    await setLimit("2");
    try {
      const a = "203.0.113.140";
      expect((await get(a)).status).toBe(200);
      expect((await get(a)).status).toBe(200);

      const refused = await get(a);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(((await refused.json()) as { error: unknown }).error).toBe("rate limited");
      expect(refused.headers.get("retry-after")).toBe("50");
      expect(refused.headers.get("etag")).toBeNull();

      const other = await get("203.0.113.141");
      expect(other.status).toBe(200);
      expect(other.headers.get("etag")).not.toBeNull();

      // The next minute window starts a fresh count.
      vi.setSystemTime(PINNED + 60_000);
      expect((await get(a)).status).toBe(200);
    } finally {
      await setLimit("60");
    }
  });
});
