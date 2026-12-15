import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { DEPENDENCY_MATCH_SQL } from "../../src/watchlists/dependencies";

// TCS-125: the stack match read over 60,000 stored dependency rows uses the
// (ecosystem, name) index, not a table scan.

beforeAll(async () => {
  const stmt = env.DB.prepare(
    "INSERT OR IGNORE INTO watchlist_dependencies (watchlist_id, ecosystem, name, dep_ecosystem, dep_name, version, source) VALUES (?, 'product', ?, 'product', ?, '1.0', 'stack')",
  );
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < 60_000; i++) stmts.push(stmt.bind(`plan125-${i % 600}`, `v${i % 500}:p${i}`, `v${i % 500}:p${i}`));
  for (let i = 0; i < stmts.length; i += 1000) await env.DB.batch(stmts.slice(i, i + 1000));
  await env.DB.prepare("ANALYZE").run();
}, 600_000);

describe("stack match query plan", () => {
  it("names idx_watchlist_dependencies_ecosystem_name", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${DEPENDENCY_MATCH_SQL}`).bind(JSON.stringify([["product", "v7:p7"]])).all<{ detail: string }>();
    const p = results.map((r) => r.detail).join("\n");
    expect(p).toContain("idx_watchlist_dependencies_ecosystem_name");
    expect(p).not.toMatch(/SCAN d\b(?! USING)/);
  });
});
