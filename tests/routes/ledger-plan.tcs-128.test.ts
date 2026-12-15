import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ledgerQueries } from "../../src/ingest/csaf";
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
});
