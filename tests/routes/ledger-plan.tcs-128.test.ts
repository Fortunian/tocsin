import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CSAF_RESOLVE_SQL, ledgerQueries } from "../../src/ingest/csaf";
import { UPSERT_SQL } from "../../src/ingest/upsert";
import { LEDGER_TABLES, ledgerSql } from "../../src/ingest/ledgers";

// TCS-128: the vendor ledgers are registered and every hot query uses an index at seeded volume.
const TABLES = ["vendor_fortinet_docs", "vendor_cisco_docs", "vendor_paloalto_docs"];
const STATES = ["ok", "empty", "pending", "failed"];

async function plan(sql: string, ...params: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

describe("vendor ledger tables", () => {
  it("are registered in LEDGER_TABLES", () => {
    expect(LEDGER_TABLES["vendor-fortinet"]).toBe("vendor_fortinet_docs");
    expect(LEDGER_TABLES["vendor-cisco"]).toBe("vendor_cisco_docs");
    expect(LEDGER_TABLES["vendor-paloalto"]).toBe("vendor_paloalto_docs");
  });

  for (const t of TABLES) {
    it(`${t}: due, mark and status reads use an index on 10,000 seeded rows`, async () => {
      const insert = env.DB.prepare(`INSERT INTO ${t} (doc_id, url, state, attempts, next_check_at) VALUES (?, ?, ?, 0, ?)`);
      const stmts = Array.from({ length: 10000 }, (_, i) => insert.bind(`d-${i}`, `https://x/${i}`, STATES[i % 4], i % 3 === 0 ? null : "2099-01-01T00:00:00Z"));
      for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
      await env.DB.prepare("ANALYZE").run();
      const q = ledgerQueries(t);
      const due = await plan(q.due, "2099-06-01T00:00:00Z", 20);
      expect(due).toContain(`idx_${t}_state_next`);
      expect(due).not.toMatch(new RegExp(`SCAN ${t}(?! USING)`));
      expect(await plan(q.mark, "ok", 1, null, null, "x", "d-1")).toMatch(/USING (INDEX sqlite_autoindex|PRIMARY KEY)/);
      const status = await plan(ledgerSql(t));
      expect(status).toContain(`idx_${t}_state_next`);
    });
  }

  it("alias resolve uses the product_aliases primary key and the catalog primary key", async () => {
    const p = await plan(CSAF_RESOLVE_SQL, JSON.stringify(["fortios", "cisco asa", "pan-os"]));
    expect(p).not.toMatch(/SCAN (a|product_aliases|c|product_catalog)(?! USING)/);
    expect(p).toMatch(/SEARCH (a|product_aliases) USING (INDEX sqlite_autoindex|PRIMARY KEY)/);
  });

  it("cross-source merge read seeks by cve_primary on 130,000 seeded advisories", async () => {
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 130000) INSERT INTO advisories (id, cve_primary, ecosystem, component, published_at, modified_at, doc_json) SELECT 'TCS128-' || i, 'CVE-2099-' || i, 'product', 'fortinet:fortios', '2026-01-01', '2026-01-01', '{}' FROM n",
    ).run();
    await env.DB.prepare("ANALYZE").run();
    const p = await plan(
      UPSERT_SQL.findByCve,
      "CVE-2099-5",
      "vendor-fortinet",
      "product",
      "fortinet:fortios",
    );
    expect(p).toMatch(/SEARCH a USING INDEX/);
    expect(p).not.toMatch(/SCAN a(?! USING)/);
  });
});
