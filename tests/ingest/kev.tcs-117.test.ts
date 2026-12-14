// TCS-117: the KEV match and byIds reads seek the right index whatever the
// planner statistics are, and same-CVE rows keep their (cve_primary, id) order.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KEV_SQL, kev } from "../../src/ingest/kev";
import type { AdvisoryInput, IngestContext } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import kevFeed from "../fixtures/kev/feed.json";
import { createKevFake, FAKE_KEV_URL } from "./enrich-fake.tcs-7";

// The KV keys of src/ingest/kev.ts (the stored catalog and the sweep watermark).
const KEV_ENTRIES_KEY = "kev:entries";
const KEV_SWEEP_KEY = "kev:sweep";
const SEEDED = 130_000;

// Every KEV read goes through the fake: 0 real network calls in this file.
let refused = 0;
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

async function plan(sql: string, binds: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

async function statRows(): Promise<number> {
  const t = await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").first<{ n: number }>();
  if (!t || t.n === 0) return 0;
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_stat1 WHERE tbl = 'advisories'").first<{ n: number }>();
  return r?.n ?? 0;
}

function expectPlans(match: string, byIds: string): void {
  expect(match).toContain("idx_advisories_cve_primary");
  expect(match).not.toContain("idx_advisories_exploited_cursor");
  expect(match).not.toMatch(/USE TEMP B-TREE/);
  expect(match).not.toMatch(/SCAN advisories(?! USING)/);
  expect(byIds).toContain("sqlite_autoindex_advisories_1");
  expect(byIds).not.toContain("idx_advisories_exploited_cursor");
  expect(byIds).not.toMatch(/SCAN advisories(?! USING)/);
}

describe("KEV query plans at 130K rows (TCS-117)", () => {
  it("match seeks idx_advisories_cve_primary with no temp B-tree, and byIds the primary key, without and with sqlite_stat1", async () => {
    // One statement seeds 130,000 rows; a third of them have no CVE.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${SEEDED})
       INSERT INTO advisories (id, cve_primary, ecosystem, component, published_at, modified_at, doc_json, cursor)
       SELECT 'tcs117_' || i, CASE WHEN i % 3 = 0 THEN NULL ELSE 'CVE-2097-' || (100000 + i) END, 'npm', 'pkg-tcs117',
              '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', '{}', 2000000000 + i FROM n`,
    ).run();
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM advisories WHERE id LIKE 'tcs117_%'").first<{ n: number }>();
    expect(count?.n).toBe(SEEDED);

    const cves = Array.from({ length: 90 }, (_, i) => `CVE-2097-${100001 + i * 7}`);
    const ids = Array.from({ length: 90 }, (_, i) => `tcs117_${1 + i * 11}`);

    // Without statistics (production state if D1 never ran ANALYZE).
    expect(await statRows()).toBe(0);
    expectPlans(await plan(KEV_SQL.match(90), cves), await plan(KEV_SQL.byIds(90), ids));

    // With statistics.
    await env.DB.prepare("ANALYZE").run();
    expect(await statRows()).toBeGreaterThan(0);
    expectPlans(await plan(KEV_SQL.match(90), cves), await plan(KEV_SQL.byIds(90), ids));

    await env.DB.prepare("DELETE FROM advisories WHERE id LIKE 'tcs117_%'").run();
  });
});

describe("KEV match order (TCS-117)", () => {
  it("two rows of one CVE stored out of id order: under a cap of 1 the smaller id is flagged and the other deferred", async () => {
    await env.CURSORS.delete(KEV_ENTRIES_KEY);
    await env.CURSORS.delete(KEV_SWEEP_KEY);
    const cve = "CVE-2098-1170001";
    // A real advisory document, written by the production upsert.
    const sourceId = "GHSA-fixture-tcs117-order";
    const doc: AdvisoryInput = {
      cve_ids: [cve],
      ecosystem: "npm",
      component: "fixture-kev117",
      affected: [{ introduced: "0", fixed: "1.0.1" }],
      fixed_versions: ["1.0.1"],
      severity: { score: 9.8, label: "critical" },
      exploited: false,
      published_at: "2026-10-20T00:00:00Z",
      modified_at: "2026-10-20T00:00:00Z",
      summary: "Fixture advisory.",
      action: "Upgrade to 1.0.1 or later.",
      references: [`https://osv.dev/vulnerability/${sourceId}`],
      sources: [{ source: "osv", source_id: sourceId, url: `https://osv.dev/vulnerability/${sourceId}` }],
    };
    await upsertAdvisory(env.DB, doc, { source: "osv", source_id: sourceId });
    const real = await env.DB.prepare(
      "SELECT a.id, a.doc_json FROM advisories a JOIN advisory_sources s ON s.advisory_id = a.id WHERE s.source = 'osv' AND s.source_id = ?",
    )
      .bind(sourceId)
      .first<{ id: string; doc_json: string }>();
    if (!real) throw new Error("seed failed");
    // Take the real row out of the match, then store two rows of the same CVE:
    // "tcs117_ord_b" first (smaller rowid), "tcs117_ord_a" second.
    await env.DB.prepare("UPDATE advisories SET exploited = 1 WHERE id = ?").bind(real.id).run();
    const insert = env.DB.prepare(
      "INSERT INTO advisories (id, cve_primary, ecosystem, component, published_at, modified_at, doc_json, cursor) VALUES (?, ?, 'npm', 'fixture-kev117', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', ?, ?)",
    );
    await insert.bind("tcs117_ord_b", cve, real.doc_json, 2100000001).run();
    await insert.bind("tcs117_ord_a", cve, real.doc_json, 2100000002).run();

    const entry = kevFeed.vulnerabilities[1];
    const ctx: IngestContext = {
      env,
      source: { id: "kev", kind: "kev", config: { feed_url: FAKE_KEV_URL, d1_retry_base_ms: 1, max_updates_per_run: 1 } },
      now: () => new Date("2026-12-12T00:30:00Z"),
      fetch: createKevFake({ body: { ...kevFeed, count: 1, vulnerabilities: [{ ...entry, cveID: cve }] } }).fetch,
    };
    const r = await kev.run(ctx);
    expect(r.errors).toEqual([]);
    expect(r.upserted).toBe(1);
    expect(r.deferred).toBe(1);
    const flags = await env.DB.prepare("SELECT id, exploited FROM advisories WHERE id IN ('tcs117_ord_a', 'tcs117_ord_b') ORDER BY id").all<{ id: string; exploited: number }>();
    expect(flags.results).toEqual([
      { id: "tcs117_ord_a", exploited: 1 },
      { id: "tcs117_ord_b", exploited: 0 },
    ]);
    await env.DB.prepare("DELETE FROM advisories WHERE id IN ('tcs117_ord_a', 'tcs117_ord_b')").run();
  });
});
