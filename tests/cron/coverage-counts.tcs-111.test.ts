import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COVERAGE_COUNT_CRON, countCsvIds, LIVE_STORED_SQL, runCoverageCounts } from "../../src/cron/coverage-counts";
import { runCron } from "../../src/cron/run";
import type { Ingester } from "../../src/ingest/types";

// TCS-111: the daily live coverage snapshot writes backfill.live_stored,
// live_skipped and live_at per enabled OSV ecosystem. The OSV bucket is a fake
// fetch: a map of URL to CSV text; any other URL throws (0 real network calls).
const CSV_BASE = "https://osv-fake.tcs111.test";
const NOW = new Date("2026-12-12T05:29:00.123Z");
const AT = "2026-12-12T05:29:00Z";

let cursor = 0;
let seq = 0;
const uniq = (tag: string) => `tcs111-${tag}-${(seq += 1)}`;

const csvOf = (ids: string[]) => ids.map((id) => `2026-12-01T00:00:00Z,${id}`).join("\n") + "\n";

function fakeFetch(files: Record<string, string>, calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (!Object.hasOwn(files, url)) throw new Error(`fake fetch: unknown URL ${url}`);
    return new Response(files[url], { status: 200 });
  }) as typeof fetch;
}

async function osvConfig(ecosystems: string[]): Promise<void> {
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(JSON.stringify({ ecosystems, csv_base: CSV_BASE })).run();
}

async function backfillRow(eco: string, skipped: number): Promise<void> {
  await env.DB.prepare("INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped) VALUES (?, '2026-10-23T00:00:00Z', '2026-10-23T01:00:00Z', 1, 0, ?)").bind(eco, skipped).run();
}

// One advisory row and its source rows.
async function advisory(eco: string, sources: { source: string; source_id: string }[]): Promise<void> {
  const id = uniq("adv");
  cursor += 1;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json, cursor) VALUES (?, ?, 'pkg', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}', ?)").bind(id, eco, cursor),
    ...sources.map((s) => env.DB.prepare("INSERT INTO advisory_sources (source, source_id, advisory_id) VALUES (?, ?, ?)").bind(s.source, s.source_id, id)),
  ]);
}

interface Live {
  ecosystem: string;
  live_stored: number | null;
  live_skipped: number | null;
  live_at: string | null;
}
async function live(eco: string): Promise<Live | null> {
  return env.DB.prepare("SELECT ecosystem, live_stored, live_skipped, live_at FROM backfill WHERE ecosystem = ?").bind(eco).first<Live>();
}

// The ticket world: npm with a backfill row (skipped 5) and Debian (skipped 3).
async function seedWorld(): Promise<void> {
  await osvConfig(["npm", "Debian", "PyPI"]);
  await backfillRow("npm", 5);
  await backfillRow("Debian", 3);
  // npm GHSA-a: as the backfill wrote it, with an nvd source row too (not counted).
  await advisory("npm", [
    { source: "osv", source_id: "GHSA-tcs111-aaaa" },
    { source: "nvd", source_id: "CVE-2026-11101" },
  ]);
  // npm GHSA-b: written by the 10-minute cron after the backfill.
  await advisory("npm", [{ source: "osv", source_id: "GHSA-tcs111-bbbb" }]);
  // Debian DSA-1: a bare doc and a per-release doc, one OSV id.
  await advisory("Debian", [{ source: "osv", source_id: "DSA-1" }]);
  await advisory("Debian", [{ source: "osv", source_id: "DSA-1#Debian:12/openssl" }]);
  // PyPI has no backfill row: never counted into npm, never created.
  await advisory("PyPI", [{ source: "osv", source_id: "PYSEC-tcs111-1" }]);
}

const NPM_CSV = csvOf([...Array.from({ length: 7 }, (_, i) => `MAL-2026-${i}`), "GHSA-tcs111-aaaa", "GHSA-tcs111-bbbb", "GHSA-tcs111-cccc"]);
const DEBIAN_CSV = csvOf(["DSA-1", "DSA-2", "DEBIAN-CVE-2026-1", "DLA-1"]);
const PYPI_CSV = csvOf(["PYSEC-tcs111-1"]);
const FILES = {
  [`${CSV_BASE}/npm/modified_id.csv`]: NPM_CSV,
  [`${CSV_BASE}/Debian/modified_id.csv`]: DEBIAN_CSV,
  [`${CSV_BASE}/PyPI/modified_id.csv`]: PYPI_CSV,
};

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await env.DB.batch([env.DB.prepare("DELETE FROM backfill"), env.DB.prepare("DELETE FROM advisory_sources"), env.DB.prepare("DELETE FROM advisories")]);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("runCoverageCounts (TCS-111)", () => {
  it("writes live stored (distinct bare OSV ids, backfill plus cron rows) and live skipped (MAX of backfill and prefixed CSV ids)", async () => {
    await seedWorld();
    const calls: string[] = [];
    const out = await runCoverageCounts(env, NOW, fakeFetch(FILES, calls));
    expect(out).toEqual({ ecosystems: 2, written: 2, csv_errors: 0 });
    expect(await live("npm")).toEqual({ ecosystem: "npm", live_stored: 2, live_skipped: 7, live_at: AT });
    expect(await live("Debian")).toEqual({ ecosystem: "Debian", live_stored: 1, live_skipped: 3, live_at: AT });
    // The backfill figures are not touched.
    const npm = await env.DB.prepare("SELECT imported, skipped FROM backfill WHERE ecosystem = 'npm'").first();
    expect(npm).toEqual({ imported: 1, skipped: 5 });
    expect(calls.sort()).toEqual([`${CSV_BASE}/Debian/modified_id.csv`, `${CSV_BASE}/npm/modified_id.csv`]);
  });

  it("a CSV fetch error for Debian: npm is written, Debian keeps its earlier values", async () => {
    await seedWorld();
    await env.DB.prepare("UPDATE backfill SET live_stored = 9, live_skipped = 8, live_at = '2026-12-10T05:29:00Z' WHERE ecosystem = 'Debian'").run();
    const { [`${CSV_BASE}/Debian/modified_id.csv`]: _, ...noDebian } = FILES;
    const out = await runCoverageCounts(env, NOW, fakeFetch(noDebian));
    expect(out).toEqual({ ecosystems: 2, written: 1, csv_errors: 1 });
    expect(await live("npm")).toEqual({ ecosystem: "npm", live_stored: 2, live_skipped: 7, live_at: AT });
    expect(await live("Debian")).toEqual({ ecosystem: "Debian", live_stored: 9, live_skipped: 8, live_at: "2026-12-10T05:29:00Z" });
  });

  it("an enabled ecosystem with no backfill row: no row created and no CSV read", async () => {
    await seedWorld();
    const calls: string[] = [];
    await runCoverageCounts(env, NOW, fakeFetch(FILES, calls));
    expect(await live("PyPI")).toBeNull();
    expect(calls).not.toContain(`${CSV_BASE}/PyPI/modified_id.csv`);
  });

  it("countCsvIds counts ids and prefixed ids across chunks, ignores blank lines, and has no row cap", async () => {
    const ids = [...Array.from({ length: 250_000 }, (_, i) => (i % 4 === 0 ? `MAL-${i}` : `GHSA-${i}`))];
    const text = ids.map((id) => `2026-12-01T00:00:00Z,${id}`).join("\r\n") + "\r\n\r\n";
    const r = await countCsvIds(fakeFetch({ [`${CSV_BASE}/crates.io/modified_id.csv`]: text }), CSV_BASE, "crates.io", ["MAL-"]);
    expect(r).toEqual({ total: 250_000, prefixed: 62_500 });
  });

  it("the fake fetch throws on any URL it does not hold (0 real network calls)", async () => {
    await expect(countCsvIds(fakeFetch({}), "https://osv-vulnerabilities.storage.googleapis.com", "npm", ["MAL-"])).rejects.toThrow(/unknown URL/);
  });

  it("runCron with 29 5 * * * writes the live columns and calls no ingester", async () => {
    await seedWorld();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(fakeFetch(FILES));
    let ingesterCalls = 0;
    const spy: Ingester = {
      id: "osv",
      async run() {
        ingesterCalls += 1;
        return { fetched: 0, upserted: 0, unchanged: 0, errors: [] };
      },
    };
    expect(COVERAGE_COUNT_CRON).toBe("29 5 * * *");
    const ctx = createExecutionContext();
    await runCron(createScheduledController({ cron: COVERAGE_COUNT_CRON, scheduledTime: Date.now() }), env, ctx, { osv: spy });
    await waitOnExecutionContext(ctx);
    expect(ingesterCalls).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const npm = await live("npm");
    expect(npm?.live_stored).toBe(2);
    expect(npm?.live_skipped).toBe(7);
    expect(npm?.live_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("EXPLAIN QUERY PLAN of LIVE_STORED_SQL on 2,000 seeded rows: SEARCH on advisories and advisory_sources, no SCAN of either", async () => {
    const ecos = ["npm", "PyPI", "Go", "Debian"];
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 2000; i++) {
      const id = uniq("plan");
      cursor += 1;
      stmts.push(
        env.DB.prepare("INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json, cursor) VALUES (?, ?, 'pkg', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}', ?)").bind(id, ecos[i % 4], cursor),
        env.DB.prepare("INSERT INTO advisory_sources (source, source_id, advisory_id) VALUES (?, ?, ?)").bind(i % 5 === 0 ? "nvd" : "osv", `GHSA-plan-${i}`, id),
      );
    }
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
    await env.DB.prepare("ANALYZE").run();
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${LIVE_STORED_SQL}`).bind("npm").all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("\n");
    expect(plan).toMatch(/SEARCH a USING (COVERING )?INDEX idx_advisories_ecosystem_cursor/);
    expect(plan).toMatch(/SEARCH s USING (COVERING )?INDEX idx_advisory_sources_advisory_id/);
    expect(plan).not.toMatch(/SCAN (a|s)\b/);
    const { results: rows } = await env.DB.prepare(LIVE_STORED_SQL).bind("npm").all<{ stored: number }>();
    expect(rows[0].stored).toBe(400);
  });
});
