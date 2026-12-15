// TCS-111: /v1/status coverage rows carry the daily live count (live_stored,
// live_skipped, live_counted_at) beside the backfill imported and skipped.
// A row with no count and every runtime row carry null. The status read keeps
// its one batch and its statement count.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { LEDGER_TABLES } from "../../src/ingest/ledgers";
import { loadStatus } from "../../src/site/data";
import { get } from "./seed.tcs-3";

interface Cov {
  ecosystem: string;
  imported: number | null;
  skipped: number | null;
  live_stored: number | null;
  live_skipped: number | null;
  live_counted_at: string | null;
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM backfill").run();
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(JSON.stringify({ ecosystems: ["npm", "PyPI", "Go"] })).run();
});

describe("/v1/status coverage live counts", () => {
  it("an OSV row shows the seeded live values next to unchanged imported/skipped; no count and runtimes are null", async () => {
    await env.DB.prepare(
      "INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped, live_stored, live_skipped, live_counted_at) VALUES ('npm', '2026-10-23T00:00:00Z', '2026-10-23T02:00:00Z', 7536, 4, 223159, 8100, 225996, '2026-12-12T04:41:00.000Z')",
    ).run();
    await env.DB.prepare("INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped) VALUES ('PyPI', '2026-10-23T00:00:00Z', '2026-10-23T02:00:00Z', 5000, 0, 12)").run();

    const res = await get("/v1/status", "203.0.113.111");
    expect(res.status).toBe(200);
    const by = new Map(((await res.json()) as { coverage: Cov[] }).coverage.map((c) => [c.ecosystem, c]));
    expect(by.get("npm")).toMatchObject({ imported: 7540, skipped: 223159, live_stored: 8100, live_skipped: 225996, live_counted_at: "2026-12-12T04:41:00.000Z" });
    expect(by.get("PyPI")).toMatchObject({ imported: 5000, skipped: 12, live_stored: null, live_skipped: null, live_counted_at: null });
    // An enabled ecosystem with no backfill row.
    expect(by.get("Go")).toMatchObject({ imported: 0, skipped: 0, live_stored: null, live_skipped: null, live_counted_at: null });
    expect(by.get("node")).toMatchObject({ imported: null, skipped: null, live_stored: null, live_skipped: null, live_counted_at: null });
  });

  it("the status read stays one batch with the base statement count", async () => {
    const batches: number[] = [];
    let prepares = 0;
    const db = new Proxy(env.DB, {
      get(t, p) {
        if (p === "prepare") return (sql: string) => ((prepares += 1), t.prepare(sql));
        if (p === "batch") return (s: D1PreparedStatement[]) => (batches.push(s.length), t.batch(s));
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    await loadStatus(db, { ledger: true, coverage: true });
    // sources + cursor + one per ledger table + backfill + osv config + node hold
    // + product history (TCS-138).
    const base = 2 + Object.keys(LEDGER_TABLES).length + 4;
    expect(batches).toEqual([base]);
    expect(prepares).toBe(base);
  });
});
