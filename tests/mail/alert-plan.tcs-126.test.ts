import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ALERT_CLAIM_SQL,
  ALERT_DELIVERED_SQL,
  ALERT_DOCS_SQL,
  ALERT_FAILED_SQL,
  ALERT_HOLD_SQL,
  ALERT_LIST_DELIVERED_SQL,
  ALERT_LISTS_SQL,
  ALERT_LOAD_SQL,
  ALERT_RETRY_SQL,
  FALLBACK_ALERTS_LEASE_SECONDS,
  FALLBACK_ALERTS_LISTS_PER_TICK,
  FALLBACK_ALERTS_MAX_ITEMS,
  FALLBACK_ALERTS_PER_KEY_PER_DAY,
  FALLBACK_UNSUBSCRIBE_BASE_URL,
} from "../../src/mail/alerts";
import { ALERT_REFUND_SQL, ALERT_RESERVE_INSERT_SQL, ALERT_RESERVE_UPDATE_SQL, ALERT_SNAPSHOT_SQL } from "../../src/mail/alert-caps";
import { EMAIL_LISTS_SQL, SWEEP_SQL } from "../../src/queue/enqueue";
import { CLAIM_SQL } from "../../src/queue/run";
import { DEPENDENCY_MATCH_SQL } from "../../src/watchlists/dependencies";

// TCS-126 query plans of the email alert pass, on 1,000 email lists and
// 5,000 deliveries rows. Production never runs ANALYZE, so each plan is
// checked without statistics and again after ANALYZE.

async function plan(sql: string, ...params: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

const BARE_SCAN = (table: string) => new RegExp(`SCAN ${table}(?! USING)`);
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

// One row per new or changed statement of TCS-126: its params, the index it
// must read (null = only "no bare SCAN"), and the tables (or aliases) it must
// never read with a bare SCAN.
const NOW = "2026-12-15T00:00:00.000Z";
const LEASE = "2026-12-15T00:05:00.000Z";
const MATCH_KEYS = JSON.stringify([["npm", "pkg126_1"], ["npm", "pkg126_2"]]);
const IDS = JSON.stringify(["adv_plan126_7", "adv_plan126_1007"]);
interface PlanCase {
  name: string;
  sql: string;
  params: unknown[];
  uses: RegExp | null;
  noScan: string[];
}
const CASES: PlanCase[] = [
  { name: "ALERT_LISTS_SQL", sql: ALERT_LISTS_SQL, params: [NOW, 200], uses: /SEARCH d USING (COVERING )?INDEX idx_deliveries_(status_next_at|watchlist_status_next_at)/, noScan: ["d", "deliveries"] },
  { name: "ALERT_LISTS_SQL (list read)", sql: ALERT_LISTS_SQL, params: [NOW, 200], uses: /INDEX idx_watchlists_delivery/, noScan: ["watchlists"] },
  { name: "ALERT_CLAIM_SQL", sql: ALERT_CLAIM_SQL, params: ["wl_plan126_7", NOW, LEASE, 100], uses: /idx_deliveries_watchlist_status_next_at/, noScan: ["deliveries"] },
  { name: "ALERT_HOLD_SQL", sql: ALERT_HOLD_SQL, params: ["2026-12-16T00:00:00.000Z", "mail_cap_key", "wl_plan126_7", LEASE, IDS], uses: /deliveries USING (COVERING )?(INDEX|PRIMARY KEY)/, noScan: ["deliveries"] },
  { name: "ALERT_LOAD_SQL", sql: ALERT_LOAD_SQL, params: ["wl_plan126_7"], uses: /SEARCH w USING (COVERING )?INDEX (sqlite_autoindex_watchlists_1 \(id=\?\)|idx_watchlists_delivery \(delivery=\? AND id=\?\))/, noScan: ["w", "k", "watchlists", "api_keys"] },
  { name: "ALERT_LOAD_SQL (key join)", sql: ALERT_LOAD_SQL, params: ["wl_plan126_7"], uses: /SEARCH k USING INDEX sqlite_autoindex_api_keys_1 \(id=\?\)/, noScan: ["k"] },
  { name: "ALERT_DOCS_SQL", sql: ALERT_DOCS_SQL, params: [IDS], uses: /SEARCH advisories USING INDEX sqlite_autoindex_advisories_1 \(id=\?\)/, noScan: ["advisories"] },
  { name: "ALERT_DELIVERED_SQL", sql: ALERT_DELIVERED_SQL, params: [NOW, "wl_plan126_7", LEASE, IDS], uses: /deliveries USING (COVERING )?(INDEX|PRIMARY KEY)/, noScan: ["deliveries"] },
  { name: "ALERT_RETRY_SQL", sql: ALERT_RETRY_SQL, params: [NOW, "wl_plan126_7", LEASE, IDS, 0], uses: /deliveries USING (COVERING )?(INDEX|PRIMARY KEY)/, noScan: ["deliveries"] },
  { name: "ALERT_FAILED_SQL", sql: ALERT_FAILED_SQL, params: [NOW, "wl_plan126_7", LEASE, IDS, "mail_send", -1], uses: /deliveries USING (COVERING )?(INDEX|PRIMARY KEY)/, noScan: ["deliveries"] },
  { name: "ALERT_LIST_DELIVERED_SQL", sql: ALERT_LIST_DELIVERED_SQL, params: [NOW, "wl_plan126_7"], uses: /SEARCH watchlists USING INDEX sqlite_autoindex_watchlists_1 \(id=\?\)/, noScan: ["watchlists"] },
  { name: "ALERT_RESERVE_INSERT_SQL", sql: ALERT_RESERVE_INSERT_SQL, params: ["alert:key_plan126_1:2026-12-15", "day:2026-12-15", NOW], uses: null, noScan: ["send_counters"] },
  { name: "ALERT_RESERVE_UPDATE_SQL", sql: ALERT_RESERVE_UPDATE_SQL, params: ["alert:key_plan126_1:2026-12-15", "day:2026-12-15", NOW, 20, 500], uses: /send_counters USING (COVERING )?INDEX sqlite_autoindex_send_counters_1/, noScan: ["send_counters"] },
  { name: "ALERT_SNAPSHOT_SQL", sql: ALERT_SNAPSHOT_SQL, params: ["alert:key_plan126_1:2026-12-15", "day:2026-12-15"], uses: /send_counters USING (COVERING )?INDEX sqlite_autoindex_send_counters_1/, noScan: ["send_counters"] },
  { name: "ALERT_REFUND_SQL", sql: ALERT_REFUND_SQL, params: ["alert:key_plan126_1:2026-12-15", "day:2026-12-15"], uses: /send_counters USING (COVERING )?INDEX sqlite_autoindex_send_counters_1/, noScan: ["send_counters"] },
  { name: "EMAIL_LISTS_SQL", sql: EMAIL_LISTS_SQL, params: ["", 100], uses: /INDEX idx_watchlists_delivery/, noScan: ["watchlists"] },
  { name: "SWEEP_SQL (email guard)", sql: SWEEP_SQL, params: ["pending", NOW, 100], uses: /INDEX idx_deliveries_status_next_at/, noScan: ["deliveries", "w", "watchlists"] },
  { name: "CLAIM_SQL (email guard)", sql: CLAIM_SQL, params: [LEASE, "wl_plan126_7", "adv_plan126_7", NOW], uses: /deliveries USING (COVERING )?(INDEX|PRIMARY KEY)/, noScan: ["deliveries", "w", "watchlists"] },
  {
    name: "DEPENDENCY_MATCH_SQL (webhook and email)",
    sql: DEPENDENCY_MATCH_SQL,
    params: [MATCH_KEYS],
    uses: /SEARCH d USING (COVERING )?INDEX idx_watchlist_dependencies_/,
    noScan: ["d", "w", "watchlists", "watchlist_dependencies"],
  },
];

describe("query plans of every new or changed TCS-126 statement", () => {
  for (const analyzed of [false, true]) {
    it(`each statement reads its index and never a bare SCAN (${analyzed ? "after" : "without"} ANALYZE)`, async () => {
      if (analyzed) await env.DB.prepare("ANALYZE").run();
      for (const c of CASES) {
        const p = await plan(c.sql, ...c.params);
        if (c.uses) expect(p, `${c.name}:\n${p}`).toMatch(c.uses);
        for (const t of c.noScan) expect(p, `${c.name} scans ${t}:\n${p}`).not.toMatch(BARE_SCAN(t));
      }
      // Adding 'email' to the delivery filter keeps the plan of the
      // webhook-only text that main runs (no new plan shape).
      const webhookOnly = DEPENDENCY_MATCH_SQL.replace("w.delivery IN ('webhook', 'email')", "w.delivery = 'webhook'");
      expect(webhookOnly).not.toBe(DEPENDENCY_MATCH_SQL);
      expect(await plan(DEPENDENCY_MATCH_SQL, MATCH_KEYS)).toBe(await plan(webhookOnly, MATCH_KEYS));
    });
  }

  it("the email guards stay in the webhook lane statements", () => {
    expect(SWEEP_SQL).toContain("w.delivery = 'email'");
    expect(CLAIM_SQL).toContain("w.delivery = 'email'");
    expect(DEPENDENCY_MATCH_SQL).toContain("w.delivery IN ('webhook', 'email')");
  });
});
