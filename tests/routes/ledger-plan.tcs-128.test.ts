import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CANDIDATE_SQL } from "../../src/check/candidates";
import { CSAF_RESOLVE_SQL, ledgerStatements } from "../../src/ingest/csaf";
import { LEDGER_TABLES, ledgerSql } from "../../src/ingest/ledgers";
import { idFor, seed as seedAdvisories, type SeedRow } from "./seed.tcs-3";

// TCS-128: EXPLAIN QUERY PLAN proof for each vendor ledger query at 10,000
// seeded rows per table, through the statements the ingester sends.
const TABLES = ["vendor_fortinet_docs", "vendor_cisco_docs", "vendor_paloalto_docs"];
const STATES = ["ok", "ok", "ok", "empty", "pending", "failed"];
const ROWS = 10_000;

async function plan(sql: string, ...params: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

async function seed(table: string): Promise<void> {
  const insert = env.DB.prepare(`INSERT INTO ${table} (doc_id, url, updated_at, state, attempts, next_check_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < ROWS; i++) {
    const state = STATES[i % STATES.length];
    const next = state === "failed" && i % 4 !== 3 ? `2026-12-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00Z` : null;
    stmts.push(insert.bind(`plan-${i}`, `https://x.fake/${i}`, "2026-12-01T00:00:00Z", state, state === "failed" ? 1 : 0, next));
  }
  for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
  await env.DB.prepare(`ANALYZE ${table}`).run();
}

describe("vendor ledger query plans at 10,000 rows per table", () => {
  it("the 3 ledgers are registered for GET /v1/status", () => {
    expect(TABLES.every((t) => Object.values(LEDGER_TABLES).includes(t))).toBe(true);
  });

  for (const table of TABLES) {
    it(`${table}: due reads, status counts and the upsert use the index or the primary key`, async () => {
      await seed(table);
      const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
      expect(count?.n).toBe(ROWS);
      const sql = ledgerStatements(table);
      const idx = `idx_${table}_state_next`;
      const noScan = new RegExp(`SCAN ${table}(?! USING)`);

      const pending = await plan(sql.duePending, 20);
      expect(pending).toContain(idx);
      expect(pending).not.toMatch(noScan);

      const failed = await plan(sql.dueFailed, "2026-12-15T00:00:00Z", 20);
      expect(failed).toContain(idx);
      expect(failed).not.toMatch(noScan);
      expect(failed).not.toContain("TEMP B-TREE");

      const counts = await plan(ledgerSql(table));
      expect(counts).toContain(idx);
      expect(counts).not.toMatch(noScan);

      const mark = await plan(sql.mark, "ok", 0, null, null, "2026-12-15T00:00:00Z", "plan-1");
      expect(mark).toMatch(/USING (INTEGER )?PRIMARY KEY|sqlite_autoindex/);

      const due = await env.DB.prepare(sql.dueFailed).bind("2026-12-15T00:00:00Z", 5).all<{ doc_id: string }>();
      expect(due.results.length).toBe(5);
    });
  }

  it("the alias resolve reads the product_aliases and product_catalog primary keys", async () => {
    const p = await plan(CSAF_RESOLVE_SQL, JSON.stringify(["fortios", "pan-os"]));
    expect(p).not.toMatch(/SCAN (a|c|product_aliases|product_catalog)(?! USING)/);
  });

  it("migration 0042 seeds the 7 appliance catalog rows and their aliases resolve", async () => {
    const { results } = await env.DB.prepare(CSAF_RESOLVE_SQL)
      .bind(JSON.stringify(["fortios", "fortimanager", "fortiproxy", "cisco ios xe software", "cisco adaptive security appliance (asa) software", "palo alto networks pan-os", "globalprotect"]))
      .all<{ alias: string; id: string; comparator: string }>();
    expect(results.map((r) => r.id).sort()).toEqual([
      "cisco:adaptive_security_appliance_software",
      "cisco:ios_xe",
      "fortinet:fortimanager",
      "fortinet:fortios",
      "fortinet:fortiproxy",
      "paloaltonetworks:globalprotect",
      "paloaltonetworks:pan-os",
    ]);
    const cmp = Object.fromEntries(results.map((r) => [r.id, r.comparator]));
    expect(cmp["fortinet:fortios"]).toBe("fortios");
    expect(cmp["cisco:adaptive_security_appliance_software"]).toBe("iosxe");
    expect(cmp["paloaltonetworks:globalprotect"]).toBe("panos");
  });

  it("the ledger state CHECK rejects an unknown state", async () => {
    await expect(env.DB.prepare("INSERT INTO vendor_cisco_docs (doc_id, url, state) VALUES ('bad', 'u', 'done')").run()).rejects.toThrow(/CHECK/);
  });

  it("the FortiOS candidate key at 130,000 advisories uses idx_advisories_component_ecosystem", async () => {
    const rows: SeedRow[] = Array.from({ length: 130_000 }, (_, i) => ({
      id: idFor("P128Q", i),
      cursor: 3_000_000 + i,
      ecosystem: i % 3 === 0 ? "product" : "npm",
      component: i % 3 === 0 ? (i % 9 === 0 ? "fortinet:fortios" : `vendor${i % 5000}:prod${i % 7}`) : `pkg-${i % 4000}`,
    }));
    await seedAdvisories(rows);
    const p = await plan(CANDIDATE_SQL, JSON.stringify([["product", "fortinet:fortios"]]));
    expect(p).toContain("USING INDEX idx_advisories_component_ecosystem");
    expect(p).not.toMatch(/SCAN advisories(?! USING)/);
  }, 600_000);
});
