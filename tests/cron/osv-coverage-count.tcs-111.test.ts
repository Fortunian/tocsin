// TCS-111: the daily OSV coverage count. It writes live_stored (distinct OSV
// ids stored now, backfill plus incremental cron) and live_skipped (the MAL-
// ids in OSV's current modified_id.csv plus the withdrawn part of the backfill
// skipped count) to the
// backfill row of each enabled ecosystem. OSV is the test-mode fake of the
// seam (tests/ingest/osv-fake.ts): 0 network calls. Every id is SYNTHETIC.
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { LIVE_STORED_SQL, liveSkipped, runOsvCoverageCount } from "../../src/cron/osv-coverage-count";
import { DELIVERY_RETENTION_AUDIT_KEY } from "../../src/cron/deliveries-retention";
import { DELIVERY_RETENTION_CRON } from "../../src/cron/run";
import { countCsvIds, OsvFormatError, OsvHttpError } from "../../src/ingest/osv-client";
import type { AdvisoryInput } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import { createOsvFake, type CsvRow, FAKE_CSV_BASE } from "../ingest/osv-fake";

const NOW = new Date("2026-12-12T04:41:00.000Z");

function doc(ecosystem: string, component: string, sourceId: string, source = "osv"): AdvisoryInput {
  return {
    cve_ids: [],
    ecosystem,
    component,
    affected: [{ introduced: "0", fixed: "1.3.1" }],
    fixed_versions: ["1.3.1"],
    severity: { score: 7.5, label: "high" },
    exploited: false,
    published_at: "2026-10-20T00:00:00Z",
    modified_at: "2026-10-20T00:00:00Z",
    summary: "Test advisory.",
    action: `Upgrade ${component} to 1.3.1 or later.`,
    references: [`https://example.com/${source}/${encodeURIComponent(sourceId)}`],
    sources: [{ source, source_id: sourceId, url: `https://example.com/${source}/${encodeURIComponent(sourceId)}` }],
  };
}
const put = (d: AdvisoryInput) => upsertAdvisory(env.DB, d, { source: d.sources[0].source, source_id: d.sources[0].source_id });

const rows = (ecosystem: string, list: string[]): CsvRow[] => list.map((id) => ({ ecosystem, modified: "2026-10-01T00:00:00Z", id }));
const csvFake = (extra: CsvRow[], failEco?: string) => {
  const fake = createOsvFake([], { extraRows: extra });
  const calls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (failEco && url === `${FAKE_CSV_BASE}/${encodeURIComponent(failEco)}/modified_id.csv`) return new Response("busy", { status: 503 });
    return fake.fetch(input);
  }) as typeof fetch;
  return { fetchFn, calls };
};

async function config(ecosystems: string[]): Promise<void> {
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(JSON.stringify({ ecosystems, csv_base: FAKE_CSV_BASE })).run();
}
async function backfillRow(eco: string, imported: number, skipped: number): Promise<void> {
  await env.DB.prepare("INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped) VALUES (?, '2026-10-23T00:00:00Z', '2026-10-23T01:00:00Z', ?, 0, ?)")
    .bind(eco, imported, skipped)
    .run();
}
type Row = { ecosystem: string; imported: number; skipped: number; live_stored: number | null; live_skipped: number | null; live_counted_at: string | null };
async function row(eco: string): Promise<Row | null> {
  return env.DB.prepare("SELECT ecosystem, imported, skipped, live_stored, live_skipped, live_counted_at FROM backfill WHERE ecosystem = ?").bind(eco).first<Row>();
}

// The three ecosystems of the fixture world and the docs the production writer stores.
async function seedWorld(): Promise<void> {
  // One Debian OSV id with docs in 3 releases (release doc keys).
  await put(doc("Debian", "tcs111-openssl", "DSA-tcs111-1"));
  await put(doc("Debian", "tcs111-openssl", "DSA-tcs111-1#Debian:11/tcs111-openssl"));
  await put(doc("Debian", "tcs111-openssl", "DSA-tcs111-1#Debian:12/tcs111-openssl"));
  // One OSV id with an npm package and a second PyPI package (second-package key).
  await put(doc("npm", "tcs111-a", "GHSA-tcs1-1100-0001"));
  await put(doc("PyPI", "tcs111-x", "GHSA-tcs1-1100-0001#PyPI/tcs111-x"));
  // An npm doc the incremental */10 cron stored after the backfill.
  await put(doc("npm", "tcs111-b", "GHSA-tcs1-1100-0002"));
  // An nvd-only advisory in npm: not an OSV id.
  await put(doc("npm", "tcs111-c", "CVE-2026-1110001", "nvd"));
}
const WORLD_CSV = [
  ...rows("Debian", ["DSA-tcs111-1", "DSA-tcs111-2"]),
  ...rows("npm", ["GHSA-tcs1-1100-0001", "GHSA-tcs1-1100-0002", "MAL-2026-11100", "MAL-2026-11101", "MAL-2026-11102"]),
  ...rows("PyPI", ["GHSA-tcs1-1100-0001", "MAL-2026-11103"]),
];

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await env.DB.prepare("DELETE FROM backfill").run();
  await env.DB.prepare("DELETE FROM advisory_sources").run();
  await env.DB.prepare("DELETE FROM advisory_cves").run();
  await env.DB.prepare("DELETE FROM advisories").run();
});
afterEach(() => {
  vi.restoreAllMocks();
});

function streamOf(text: string): typeof fetch {
  return (async () => new Response(text, { status: 200 })) as unknown as typeof fetch;
}

describe("countCsvIds (OSV seam)", () => {
  it("counts every id and the ids with a skip prefix; CRLF ends and a blank last line are read like listModifiedSince", async () => {
    const csv = "2026-10-05T00:00:00Z,GHSA-a\r\n2026-10-04T00:00:00Z,MAL-1\r\n2026-10-03T00:00:00Z,GHSA-b\r\n2026-10-02T00:00:00Z,MAL-2\r\n2026-10-01T00:00:00Z,PYSEC-c\r\n\r\n";
    expect(await countCsvIds(streamOf(csv), FAKE_CSV_BASE, "npm", ["MAL-"])).toEqual({ total: 5, skipped: 2 });
    expect(await countCsvIds(streamOf(csv), FAKE_CSV_BASE, "npm", [])).toEqual({ total: 5, skipped: 0 });
    // No trailing newline: the last line still counts.
    expect(await countCsvIds(streamOf("2026-10-01T00:00:00Z,GHSA-a\n2026-10-01T00:00:00Z,MAL-1"), FAKE_CSV_BASE, "npm", ["MAL-"])).toEqual({ total: 2, skipped: 1 });
  });

  it("a malformed line throws OsvFormatError; HTTP 404 throws OsvHttpError", async () => {
    await expect(countCsvIds(streamOf("2026-10-01T00:00:00Z,GHSA-a\nno-comma-here\n"), FAKE_CSV_BASE, "npm", ["MAL-"])).rejects.toBeInstanceOf(OsvFormatError);
    const notFound = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    await expect(countCsvIds(notFound, FAKE_CSV_BASE, "npm", ["MAL-"])).rejects.toBeInstanceOf(OsvHttpError);
  });
});

describe("runOsvCoverageCount", () => {
  it("stored count: one OSV id counts once per ecosystem (release docs, second package), incremental docs count, nvd-only does not", async () => {
    await config(["Debian", "npm", "PyPI"]);
    await backfillRow("Debian", 1, 0);
    await backfillRow("npm", 1, 223);
    await backfillRow("PyPI", 1, 0);
    await seedWorld();
    const { fetchFn } = csvFake(WORLD_CSV);

    expect(await runOsvCoverageCount(env, NOW, fetchFn)).toEqual({ counted: 3 });

    expect(await row("Debian")).toEqual({ ecosystem: "Debian", imported: 1, skipped: 0, live_stored: 1, live_skipped: 0, live_counted_at: NOW.toISOString() });
    // npm: 3 MAL- ids in the CSV now, backfill skipped 223, so 220 withdrawn: live_skipped 223.
    expect(await row("npm")).toEqual({ ecosystem: "npm", imported: 1, skipped: 223, live_stored: 2, live_skipped: 223, live_counted_at: NOW.toISOString() });
    expect(await row("PyPI")).toEqual({ ecosystem: "PyPI", imported: 1, skipped: 0, live_stored: 1, live_skipped: 1, live_counted_at: NOW.toISOString() });
  });

  it("live_skipped holds the withdrawn ids the backfill left out (TCS-91 Pub: 14 ids, 2 withdrawn, 0 MAL-)", async () => {
    await config(["Pub"]);
    await backfillRow("Pub", 12, 2);
    for (let i = 0; i < 12; i += 1) await put(doc("Pub", `tcs111-pub-${i}`, `GHSA-tcs1-11pb-${String(i).padStart(4, "0")}`));
    const ids = Array.from({ length: 14 }, (_, i) => `GHSA-tcs1-11pb-${String(i).padStart(4, "0")}`);
    const { fetchFn } = csvFake(rows("Pub", ids));
    await runOsvCoverageCount(env, NOW, fetchFn);
    expect(await row("Pub")).toMatchObject({ live_stored: 12, live_skipped: 2 });
  });

  it("liveSkipped: the MAL- ids now plus the backfill skipped ids that are not MAL-, floor 0", () => {
    expect(liveSkipped(0, 2)).toBe(2);
    expect(liveSkipped(3, 223)).toBe(223);
    // More MAL- ids now than the backfill skipped in all: the withdrawn part is 0, never negative.
    expect(liveSkipped(5, 2)).toBe(5);
    expect(liveSkipped(0, 0)).toBe(0);
  });

  it("an enabled ecosystem with no backfill row gets no row and no fetch", async () => {
    await config(["npm", "Go"]);
    await backfillRow("npm", 0, 0);
    await seedWorld();
    const { fetchFn, calls } = csvFake(WORLD_CSV);
    await runOsvCoverageCount(env, NOW, fetchFn);
    expect(calls).toEqual([`${FAKE_CSV_BASE}/npm/modified_id.csv`]);
    expect(await row("Go")).toBeNull();
    expect((await row("npm"))?.live_stored).toBe(2);
  });

  it("a CSV 503 for one of two ecosystems: the other row is written, the failed row keeps its old values, the job rejects by name", async () => {
    await config(["npm", "PyPI"]);
    await backfillRow("npm", 0, 0);
    await backfillRow("PyPI", 0, 0);
    await env.DB.prepare("UPDATE backfill SET live_stored = 7, live_skipped = 8, live_counted_at = '2026-12-10T04:41:00.000Z' WHERE ecosystem = 'PyPI'").run();
    await seedWorld();
    const { fetchFn } = csvFake(WORLD_CSV, "PyPI");
    await expect(runOsvCoverageCount(env, NOW, fetchFn)).rejects.toThrow(/count failed for PyPI/);
    expect(await row("npm")).toMatchObject({ live_stored: 2, live_skipped: 3, live_counted_at: NOW.toISOString() });
    expect(await row("PyPI")).toMatchObject({ live_stored: 7, live_skipped: 8, live_counted_at: "2026-12-10T04:41:00.000Z" });
  });

  it("a second run with the same data writes the same counts (idempotent)", async () => {
    await config(["Debian", "npm", "PyPI"]);
    for (const e of ["Debian", "npm", "PyPI"]) await backfillRow(e, 0, 0);
    await seedWorld();
    const { fetchFn } = csvFake(WORLD_CSV);
    await runOsvCoverageCount(env, NOW, fetchFn);
    const first = await env.DB.prepare("SELECT ecosystem, live_stored, live_skipped FROM backfill ORDER BY ecosystem").all();
    await runOsvCoverageCount(env, new Date(NOW.getTime() + 86_400_000), fetchFn);
    const second = await env.DB.prepare("SELECT ecosystem, live_stored, live_skipped FROM backfill ORDER BY ecosystem").all();
    expect(second.results).toEqual(first.results);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM backfill").first<{ n: number }>()).toEqual({ n: 3 });
  });

  it("EXPLAIN QUERY PLAN of the stored count on 2,000 seeded docs: both indexes, no SCAN", async () => {
    const ins: D1PreparedStatement[] = [];
    for (let i = 0; i < 2000; i += 1) {
      const eco = i % 2 === 0 ? "npm" : "Debian";
      const id = `tcs111plan${String(i).padStart(6, "0")}`;
      ins.push(
        env.DB.prepare("INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json, cursor) VALUES (?, ?, 'c', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', '{}', ?)").bind(id, eco, 900000 + i),
        env.DB.prepare("INSERT INTO advisory_sources (source, source_id, advisory_id) VALUES ('osv', ?, ?)").bind(eco === "Debian" ? `DSA-tcs111-${i}#Debian:12/c` : `GHSA-tcs111-${i}`, id),
      );
    }
    for (let i = 0; i < ins.length; i += 500) await env.DB.batch(ins.slice(i, i + 500));
    await env.DB.prepare("ANALYZE").run();
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${LIVE_STORED_SQL}`).bind("npm").all<{ detail: string }>();
    const details = plan.results.map((r) => r.detail);
    expect(details.some((d) => /SEARCH a USING (COVERING )?INDEX idx_advisories_ecosystem_cursor \(ecosystem=\?\)/.test(d)), details.join(" | ")).toBe(true);
    expect(details.some((d) => /SEARCH s USING INDEX idx_advisory_sources_advisory_id \(advisory_id=\?\)/.test(d)), details.join(" | ")).toBe(true);
    expect(details.filter((d) => d.startsWith("SCAN")), details.join(" | ")).toEqual([]);
    expect(await env.DB.prepare(LIVE_STORED_SQL).bind("npm").first<{ n: number }>()).toEqual({ n: 1000 });
  });
});

describe("the daily cron 41 4 * * * (production entry point)", () => {
  it("worker.scheduled writes the live counts through globalThis.fetch to the OSV seam", async () => {
    await config(["npm"]);
    await backfillRow("npm", 0, 0);
    await seedWorld();
    const { fetchFn } = csvFake(WORLD_CSV);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchFn);
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: DELIVERY_RETENTION_CRON, scheduledTime: NOW.getTime() }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(spy.mock.calls.map((c) => String(c[0]))).toEqual([`${FAKE_CSV_BASE}/npm/modified_id.csv`]);
    expect(await row("npm")).toMatchObject({ live_stored: 2, live_skipped: 3 });
  });

  it("with no backfill row the daily cron makes 0 fetch calls and the retention jobs still run", async () => {
    await config(["npm", "PyPI"]);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("tcs-111: no fetch expected");
    });
    const before = Date.now();
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: DELIVERY_RETENTION_CRON, scheduledTime: NOW.getTime() }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(spy).not.toHaveBeenCalled();
    const audit = JSON.parse((await env.CURSORS.get(DELIVERY_RETENTION_AUDIT_KEY)) ?? "{}") as { ran_at?: string };
    expect(Date.parse(audit.ran_at ?? "")).toBeGreaterThanOrEqual(before - 1000);
  });
});
