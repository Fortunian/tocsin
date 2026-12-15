import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CSAF_RESOLVE_SQL, ledgerSqlFor } from "../../src/ingest/csaf";
import { UPSERT_SQL } from "../../src/ingest/upsert";
import { idFor, seed as seedAdvisories, type SeedRow } from "./seed.tcs-3";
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

beforeAll(async () => {
  const rows: SeedRow[] = Array.from({ length: 130_000 }, (_, i) => ({
    id: idFor("V128Q", i),
    cursor: 3_000_000 + i,
    ecosystem: i % 3 === 0 ? "product" : "npm",
    cve: `CVE-2024-${String(i).padStart(6, "0")}`,
    component: i % 3 === 0 ? ["fortinet:fortios", "cisco:ios_xe", "paloaltonetworks:pan-os"][i % 9 / 3 | 0] : `pkg-${i % 4000}`,
  }));
  await seedAdvisories(rows);
}, 600_000);

describe("TCS-128 vendor ledgers at 10,000 rows each, 130,000 advisories", () => {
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
    const p = await plan(CSAF_RESOLVE_SQL, JSON.stringify(names));
    expect(p).toMatch(/SEARCH a USING (PRIMARY KEY|INDEX sqlite_autoindex_product_aliases)/);
    expect(p).toMatch(/SEARCH c USING (PRIMARY KEY|INDEX sqlite_autoindex_product_catalog)/);
    expect(p).not.toMatch(/SCAN (a|c)\b(?! USING)/);
  });

  it("the vendor merge reads by CVE and source pair use indexes at 130,000 advisories", async () => {
    const byCve = await plan(UPSERT_SQL.findByCve, "CVE-2024-0001", "vendor-fortinet", "product", "fortinet:fortios");
    expect(byCve).toContain("idx_advisories_cve_primary");
    expect(byCve).not.toMatch(/SCAN (a|advisories)\b(?! USING)/);
    const byPair = await plan(UPSERT_SQL.findByPair, "vendor-cisco", "cisco-sa-x");
    expect(byPair).not.toMatch(/SCAN (s|a)\b(?! USING)/);
  });
});
