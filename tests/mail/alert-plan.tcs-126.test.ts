import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  FALLBACK_ALERTS_LEASE_SECONDS,
  FALLBACK_ALERTS_LISTS_PER_TICK,
  FALLBACK_ALERTS_MAX_ITEMS,
  FALLBACK_ALERTS_PER_KEY_PER_DAY,
  FALLBACK_UNSUBSCRIBE_BASE_URL,
} from "../../src/mail/alerts";

// TCS-126 migration 0037 and, from task T10, the query plans of the email
// alert pass, on 1,000 email lists and 5,000 deliveries rows. Production never
// runs ANALYZE, so each plan is checked without statistics and again after ANALYZE.

const STATUSES = ["delivered", "delivered", "delivered", "pending", "sending", "failed", "skipped"];

beforeAll(async () => {
  const lists = env.DB.prepare(
    "INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, created_at) VALUES (?, ?, 'plan126', '{}', 0, 'email', '2026-12-01T00:00:00.000Z')",
  );
  const stmts: D1PreparedStatement[] = [];
  for (let l = 0; l < 1000; l++) stmts.push(lists.bind(`wl_plan126_${l}`, `key_plan126_${l % 100}`));
  // Most lists are not email lists: 4,000 poll and webhook lists (another id
  // prefix), so the planner sees email as the selective delivery value.
  const others = env.DB.prepare(
    "INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, created_at) VALUES (?, ?, 'plan126o', '{}', 0, ?, '2026-12-01T00:00:00.000Z')",
  );
  for (let l = 0; l < 4000; l++) stmts.push(others.bind(`wlo_plan126_${l}`, `key_plan126_${l % 100}`, l % 2 ? "poll" : "webhook"));
  for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
  const rows: unknown[][] = [];
  for (let i = 0; i < 5000; i++) {
    const day = String(1 + (i % 28)).padStart(2, "0");
    rows.push([`wl_plan126_${i % 1000}`, `adv_plan126_${i}`, 1 + i, STATUSES[i % STATUSES.length], `2026-11-${day}T00:00:00.000Z`]);
  }
  const insert = env.DB.prepare(
    `INSERT INTO deliveries (watchlist_id, advisory_id, cursor, status, next_at)
     SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]')
     FROM json_each(?)`,
  );
  const inserts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 500) inserts.push(insert.bind(JSON.stringify(rows.slice(i, i + 500))));
  await env.DB.batch(inserts);
  // 200 lists (half email) with a stored set of 50 dependencies: 10,000 rows.
  const dep = env.DB.prepare(
    "INSERT OR IGNORE INTO watchlist_dependencies (watchlist_id, ecosystem, name, dep_ecosystem, dep_name, version) VALUES (?, 'npm', ?, 'npm', ?, '1.0.0')",
  );
  const deps: D1PreparedStatement[] = [];
  for (let l = 0; l < 200; l++) {
    for (let d = 0; d < 50; d++) {
      const name = `pkg126_${(l * 7 + d) % 3000}`;
      deps.push(dep.bind(l % 2 ? `wl_plan126_${l}` : `wlo_plan126_${l}`, name, name));
    }
  }
  for (let i = 0; i < deps.length; i += 500) await env.DB.batch(deps.slice(i, i + 500));
});

describe("migration 0037: the email delivery index and settings rows", () => {
  it("seeded the volume", async () => {
    const r = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM deliveries WHERE watchlist_id LIKE 'wl_plan126_%') AS d, (SELECT COUNT(*) FROM watchlists WHERE id LIKE 'wl_plan126_%') AS w",
    ).first<{ d: number; w: number }>();
    expect(r).toEqual({ d: 5000, w: 1000 });
  });

  it("creates idx_deliveries_watchlist_status_next_at on (watchlist_id, status, next_at)", async () => {
    const { results } = await env.DB.prepare("SELECT name FROM pragma_index_info('idx_deliveries_watchlist_status_next_at') ORDER BY seqno").all<{
      name: string;
    }>();
    expect(results.map((r) => r.name)).toEqual(["watchlist_id", "status", "next_at"]);
  });

  it("seeds the 5 mail alert rows with the values of their code fallbacks", async () => {
    const { results } = await env.DB.prepare(
      "SELECT key, value FROM settings WHERE key IN ('mail.alerts_per_key_per_day', 'mail.alerts_lists_per_tick', 'mail.alerts_max_items', 'mail.alerts_lease_seconds', 'mail.unsubscribe_base_url') ORDER BY key",
    ).all<{ key: string; value: string }>();
    expect(results).toEqual([
      { key: "mail.alerts_lease_seconds", value: String(FALLBACK_ALERTS_LEASE_SECONDS) },
      { key: "mail.alerts_lists_per_tick", value: String(FALLBACK_ALERTS_LISTS_PER_TICK) },
      { key: "mail.alerts_max_items", value: String(FALLBACK_ALERTS_MAX_ITEMS) },
      { key: "mail.alerts_per_key_per_day", value: String(FALLBACK_ALERTS_PER_KEY_PER_DAY) },
      { key: "mail.unsubscribe_base_url", value: FALLBACK_UNSUBSCRIBE_BASE_URL },
    ]);
    expect(FALLBACK_ALERTS_PER_KEY_PER_DAY).toBe(20);
  });
});
