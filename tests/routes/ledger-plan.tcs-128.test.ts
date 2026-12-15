import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ledgerSqlFor } from "../../src/ingest/csaf";
import { LEDGER_TABLES, ledgerSql } from "../../src/ingest/ledgers";

const VENDORS = { "vendor-fortinet": "vendor_fortinet_docs", "vendor-cisco": "vendor_cisco_docs", "vendor-paloalto": "vendor_paloalto_docs" };
const STATES = ["ok", "empty", "pending", "failed"];

async function plan(sql: string, ...params: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

async function seed(table: string, count: number): Promise<void> {
  const insert = env.DB.prepare(`INSERT INTO ${table} (doc_id, url, updated_at, state, attempts, next_check_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < count; i++) {
    const state = STATES[i % 4];
    stmts.push(insert.bind(`${table}-${i}`, `https://example.test/${i}.json`, "2026-12-01T00:00:00Z", state, state === "failed" ? 1 : 0, state === "failed" ? "2026-12-15T00:00:00Z" : null));
  }
  for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
}

describe("TCS-128 vendor ledgers at 10,000 rows each", () => {
  it("registers the 3 ledgers in LEDGER_TABLES", () => {
    for (const [id, table] of Object.entries(VENDORS)) expect(LEDGER_TABLES[id]).toBe(table);
  });

  it("serves every ledger query from the PK or idx_<t>_state_next, with no table scan", async () => {
    for (const table of Object.values(VENDORS)) {
      await seed(table, 10_000);
      await env.DB.prepare("ANALYZE").run();
      const L = ledgerSqlFor(table);
      const idx = `idx_${table}_state_next`;
      for (const p of [await plan(L.duePending, 20), await plan(L.dueFailed, "2026-12-16T00:00:00Z", 20), await plan(ledgerSql(table))]) {
        expect(p).toContain(idx);
        expect(p).not.toMatch(new RegExp(`SCAN ${table}(?! USING)`));
      }
      expect(await plan(L.setState, "ok", 0, null, null, "x", `${table}-1`)).toMatch(/PRIMARY KEY|sqlite_autoindex/);
    }
  });

  it("resolves the 7 appliance products by alias", async () => {
    const names = ["fortios", "fortimanager", "fortiproxy", "ios xe", "asa", "pan-os", "globalprotect"];
    const { results } = await env.DB.prepare(`SELECT a.alias, a.product_id FROM json_each(?) k CROSS JOIN product_aliases a ON a.alias = k.value`).bind(JSON.stringify(names)).all();
    expect(results).toHaveLength(7);
  });
});
