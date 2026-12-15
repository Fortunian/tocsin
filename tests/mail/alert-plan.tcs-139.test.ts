import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ALERT_CLAIM_SQL,
  ALERT_GROUP_CLAIM_SQL,
  FALLBACK_ALERTS_DAILY_CAP,
  FALLBACK_PROVIDER_RETRY_SECONDS,
  FALLBACK_SEND_INTERVAL_MS,
  FALLBACK_SEND_TIMEOUT_MS,
} from "../../src/mail/alerts";
import { FALLBACK_DAILY_SEND_CAP } from "../../src/routes/keys";

// TCS-139 migration 0047: the deliveries.send_key column, the 4 settings rows,
// and the query plans of the two alert claims on 1,000 email lists and
// 5,000 deliveries rows (the 0037 seeded volume). Production never runs
// ANALYZE, so each plan is checked without statistics and again after ANALYZE.

const STATUSES = ["delivered", "delivered", "delivered", "pending", "sending", "failed", "skipped"];
const P = "plan139";

beforeAll(async () => {
  const lists = env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, created_at) VALUES (?, ?, '${P}', '{}', 0, ?, '2026-12-01T00:00:00.000Z')`,
  );
  const stmts: D1PreparedStatement[] = [];
  for (let l = 0; l < 1000; l++) stmts.push(lists.bind(`wl_${P}_${l}`, `key_${P}_${l % 100}`, "email"));
  for (let l = 0; l < 4000; l++) stmts.push(lists.bind(`wlo_${P}_${l}`, `key_${P}_${l % 100}`, l % 2 ? "poll" : "webhook"));
  for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
  const rows: unknown[][] = [];
  for (let i = 0; i < 5000; i++) {
    const day = String(1 + (i % 28)).padStart(2, "0");
    // One row in 10 carries a send_key (a group stamped before a send).
    const key = i % 10 === 0 ? `sk_${P}_${i % 1000}` : null;
    rows.push([`wl_${P}_${i % 1000}`, `adv_${P}_${i}`, 1 + i, STATUSES[i % STATUSES.length], `2026-11-${day}T00:00:00.000Z`, key]);
  }
  const insert = env.DB.prepare(
    `INSERT INTO deliveries (watchlist_id, advisory_id, cursor, status, next_at, send_key)
     SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]')
     FROM json_each(?)`,
  );
  const inserts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 500) inserts.push(insert.bind(JSON.stringify(rows.slice(i, i + 500))));
  await env.DB.batch(inserts);
});

async function plan(sql: string, binds: unknown[]): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...binds)
    .all<{ detail: string }>();
  return results.map((r) => r.detail);
}

const NOW = "2026-11-30T00:00:00.000Z";
const LEASE = "2026-11-30T00:05:00.000Z";

function expectIndexed(details: string[]) {
  const text = details.join("\n");
  expect(text).toContain("idx_deliveries_watchlist_status_next_at");
  for (const d of details) expect(d).not.toMatch(/^SCAN deliveries\b/);
}

describe("migration 0047: send_key, settings rows and the alert claim plans", () => {
  it("seeded the volume", async () => {
    const r = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM deliveries WHERE watchlist_id LIKE 'wl_${P}_%') AS d, (SELECT COUNT(*) FROM watchlists WHERE id LIKE 'wl_${P}_%') AS w`,
    ).first<{ d: number; w: number }>();
    expect(r).toEqual({ d: 5000, w: 1000 });
  });

  it("adds the nullable deliveries.send_key column", async () => {
    const { results } = await env.DB.prepare("SELECT name, \"notnull\" AS nn FROM pragma_table_info('deliveries') WHERE name = 'send_key'").all<{
      name: string;
      nn: number;
    }>();
    expect(results).toEqual([{ name: "send_key", nn: 0 }]);
  });

  it("seeds the 4 rows with the values of their code fallbacks", async () => {
    const { results } = await env.DB.prepare(
      "SELECT key, value FROM settings WHERE key IN ('mail.alerts_daily_cap', 'mail.send_timeout_ms', 'mail.send_interval_ms', 'mail.provider_retry_seconds') ORDER BY key",
    ).all<{ key: string; value: string }>();
    expect(results).toEqual([
      { key: "mail.alerts_daily_cap", value: String(FALLBACK_ALERTS_DAILY_CAP) },
      { key: "mail.provider_retry_seconds", value: String(FALLBACK_PROVIDER_RETRY_SECONDS) },
      { key: "mail.send_interval_ms", value: String(FALLBACK_SEND_INTERVAL_MS) },
      { key: "mail.send_timeout_ms", value: String(FALLBACK_SEND_TIMEOUT_MS) },
    ]);
    expect([FALLBACK_ALERTS_DAILY_CAP, FALLBACK_SEND_TIMEOUT_MS, FALLBACK_SEND_INTERVAL_MS, FALLBACK_PROVIDER_RETRY_SECONDS]).toEqual([400, 10000, 500, 300]);
  });

  it("seeded alerts cap is below the seeded total daily cap", async () => {
    const r = await env.DB.prepare(
      "SELECT (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'mail.alerts_daily_cap') AS a, (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'mail.daily_send_cap') AS t",
    ).first<{ a: number; t: number }>();
    expect(r!.a).toBeLessThan(r!.t);
    expect(FALLBACK_ALERTS_DAILY_CAP).toBeLessThan(FALLBACK_DAILY_SEND_CAP);
  });

  for (const analyzed of [false, true]) {
    const tag = analyzed ? "after ANALYZE" : "without statistics";
    it(`ALERT_CLAIM_SQL uses idx_deliveries_watchlist_status_next_at, no SCAN deliveries (${tag})`, async () => {
      if (analyzed) await env.DB.prepare("ANALYZE").run();
      const details = await plan(ALERT_CLAIM_SQL, [`wl_${P}_7`, NOW, LEASE, 100]);
      expectIndexed(details);
    });

    it(`ALERT_GROUP_CLAIM_SQL uses idx_deliveries_watchlist_status_next_at, no SCAN deliveries (${tag})`, async () => {
      if (analyzed) await env.DB.prepare("ANALYZE").run();
      const details = await plan(ALERT_GROUP_CLAIM_SQL, [`wl_${P}_7`, NOW, LEASE]);
      expectIndexed(details);
    });
  }
});
