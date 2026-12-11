import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { get } from "./seed.tcs-3";

// TCS-111: /v1/status coverage rows carry the daily live snapshot beside the
// backfill figures, through the production route.
interface Row {
  ecosystem: string;
  imported: number | null;
  skipped: number | null;
  live_stored: number | null;
  live_skipped: number | null;
  live_at: string | null;
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM backfill").run();
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(JSON.stringify({ ecosystems: ["npm", "Debian", "PyPI"] })).run();
});

describe("/v1/status coverage live figures (TCS-111)", () => {
  it("an OSV row shows live_stored, live_skipped, live_at next to the unchanged imported and skipped; runtime and no-snapshot rows are null", async () => {
    await env.DB.prepare(
      "INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped, live_stored, live_skipped, live_at) VALUES ('npm', '2026-10-23T00:00:00Z', '2026-10-23T02:00:00Z', 7500, 36, 223159, 8100, 225996, '2026-12-12T05:29:00Z')",
    ).run();
    await env.DB.prepare("INSERT INTO backfill (ecosystem, started_at, imported, skipped) VALUES ('Debian', '2026-10-23T00:00:00Z', 30000, 4)").run();

    const res = await get("/v1/status", "203.0.113.111");
    expect(res.status).toBe(200);
    const s = (await res.json()) as { coverage: Row[] };
    const by = new Map(s.coverage.map((c) => [c.ecosystem, c]));
    expect(by.get("npm")).toMatchObject({ imported: 7536, skipped: 223159, live_stored: 8100, live_skipped: 225996, live_at: "2026-12-12T05:29:00Z" });
    expect(by.get("Debian")).toMatchObject({ imported: 30000, skipped: 4, live_stored: null, live_skipped: null, live_at: null });
    expect(by.get("PyPI")).toMatchObject({ imported: 0, skipped: 0, live_stored: null, live_skipped: null, live_at: null });
    expect(by.get("node")).toMatchObject({ imported: null, skipped: null, live_stored: null, live_skipped: null, live_at: null });
  });
});
