// TCS-130: the daily OSV coverage count.
// - live_skipped is a live count: the MAL- ids in today's CSV plus the ids OSV
//   marks withdrawn today (checked per id through the OSV seam, ledger
//   osv_id_checks). The backfill `skipped` figure is not read.
// - live_missing / live_missing_sample: the ids in today's CSV that are not
//   stored and not skipped, with a cause per sample id.
// - The stored count runs in chunks of ids (settings row osv.coverage.chunk_ids),
//   each statement in withD1Retry, and the summary line has ms and statements
//   per ecosystem.
// OSV is the test-mode fake of the seam (tests/ingest/osv-fake.ts): 0 network
// calls. Every id is SYNTHETIC (tcs130 in the id).
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import * as countJob from "../../src/cron/osv-coverage-count";
import { runOsvCoverageCount } from "../../src/cron/osv-coverage-count";
import { DELIVERY_RETENTION_CRON } from "../../src/cron/run";
import type { Env } from "../../src/env";
import type { AdvisoryInput } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import { osvRecord } from "../backfill/zip-fixture.tcs-32";
import { createOsvFake, type CsvRow, FAKE_API_BASE, FAKE_CSV_BASE, type FakeRecord } from "../ingest/osv-fake";
import { OVERLOAD_MESSAGE } from "../ingest/d1-spy.tcs-110";
import { get } from "../routes/seed.tcs-3";

// The SQL constants this ticket adds. Read through the module object so the
// file still loads (and its cases go red one by one) on code without them.
const CHUNK_SQL = (countJob as Record<string, unknown>).CHUNK_SQL as string;
const CHECK_RETENTION_SQL = (countJob as Record<string, unknown>).CHECK_RETENTION_SQL as string;
const CHECK_DELETE_STORED_SQL = (countJob as Record<string, unknown>).CHECK_DELETE_STORED_SQL as string;

const NOW = new Date("2026-12-15T04:41:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

function doc(ecosystem: string, component: string, sourceId: string): AdvisoryInput {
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
    references: [`https://example.com/osv/${encodeURIComponent(sourceId)}`],
    sources: [{ source: "osv", source_id: sourceId, url: `https://example.com/osv/${encodeURIComponent(sourceId)}` }],
  };
}
const put = (d: AdvisoryInput) => upsertAdvisory(env.DB, d, { source: "osv", source_id: d.sources[0].source_id });
const rows = (ecosystem: string, list: string[], modified = "2026-10-01T00:00:00Z"): CsvRow[] => list.map((id) => ({ ecosystem, modified, id }));
const rec = (id: string, eco: string, extra: Record<string, unknown> = {}) => ({ ...osvRecord(id, eco, `pkg-${id.toLowerCase()}`), ...extra }) as FakeRecord;
const pad = (i: number, n = 6) => String(i).padStart(n, "0");

// Every OSV call goes to the fake; any other URL throws in the fake. The CSV
// lists exactly csvRows; the API answers from records (no record: 404).
function fakeFetch(records: FakeRecord[], csvRows: CsvRow[], failIds: Record<string, number> = {}) {
  const csv = createOsvFake([], { extraRows: csvRows });
  const api = createOsvFake(records, { failIds });
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return url.startsWith(`${FAKE_CSV_BASE}/`) ? csv.fetch(input) : api.fetch(input);
  }) as typeof fetch;
  return { fetchFn, vulnCalls: api.vulnCalls };
}

async function config(ecosystems: string[], extra: Record<string, unknown> = {}): Promise<void> {
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'")
    .bind(JSON.stringify({ ecosystems, csv_base: FAKE_CSV_BASE, api_base: FAKE_API_BASE, ...extra }))
    .run();
}
async function backfillRow(eco: string, imported: number, skipped: number): Promise<void> {
  await env.DB.prepare("INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped) VALUES (?, '2026-10-23T00:00:00Z', '2026-10-23T01:00:00Z', ?, 0, ?)")
    .bind(eco, imported, skipped)
    .run();
}
async function setting(key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}
type Row = { live_stored: number | null; live_skipped: number | null; live_missing: number | null; live_missing_sample: string | null; live_counted_at: string | null };
async function row(eco: string): Promise<Row | null> {
  return env.DB.prepare("SELECT live_stored, live_skipped, live_missing, live_missing_sample, live_counted_at FROM backfill WHERE ecosystem = ?").bind(eco).first<Row>();
}
type Check = { ecosystem: string; osv_id: string; outcome: string; detail: string | null; checked_at: string };
async function checks(): Promise<Check[]> {
  return (await env.DB.prepare("SELECT ecosystem, osv_id, outcome, detail, checked_at FROM osv_id_checks ORDER BY ecosystem, osv_id").all<Check>()).results;
}
async function putCheck(eco: string, id: string, outcome: string, checkedAt: string): Promise<void> {
  await env.DB.prepare("INSERT INTO osv_id_checks (ecosystem, osv_id, outcome, detail, checked_at) VALUES (?, ?, ?, NULL, ?)").bind(eco, id, outcome, checkedAt).run();
}
function summary(): Record<string, unknown> {
  const calls = logSpy.mock.calls;
  const lines = calls.map((c) => String(c[0])).filter((l) => l.includes('"lane":"osv-coverage"') && l.includes('"read"'));
  expect(lines.length, "one summary line").toBe(1);
  return JSON.parse(lines[0]) as Record<string, unknown>;
}

// An env whose DB counts the CHUNK_SQL statements and can throw the D1
// overload error on chosen chunk calls (1-based, failed attempts included).
function chunkSpy(real: Env, failCalls: number[] = []) {
  const state = { calls: 0 };
  const db = new Proxy(real.DB, {
    get(t, p) {
      if (p === "prepare") {
        return (sql: string) => {
          const stmt = t.prepare(sql);
          if (sql !== CHUNK_SQL) return stmt;
          return new Proxy(stmt, {
            get(s, q) {
              if (q === "bind") {
                return (...args: unknown[]) => {
                  const bound = s.bind(...args);
                  return new Proxy(bound, {
                    get(b, r) {
                      if (r === "all") {
                        return async () => {
                          state.calls += 1;
                          if (failCalls.includes(state.calls)) throw new Error(OVERLOAD_MESSAGE);
                          return b.all();
                        };
                      }
                      const v = Reflect.get(b, r);
                      return typeof v === "function" ? v.bind(b) : v;
                    },
                  });
                };
              }
              const v = Reflect.get(s, q);
              return typeof v === "function" ? v.bind(s) : v;
            },
          });
        };
      }
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { env: { ...real, DB: db } as Env, state };
}

let logSpy: { mock: { calls: unknown[][] } };
beforeEach(async () => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await env.DB.prepare("DELETE FROM backfill").run();
  await env.DB.prepare("DELETE FROM advisory_sources").run();
  await env.DB.prepare("DELETE FROM advisory_cves").run();
  await env.DB.prepare("DELETE FROM advisories").run();
  await env.DB.prepare("DELETE FROM osv_id_checks").run().catch(() => {});
  await env.DB.prepare("DELETE FROM settings WHERE key LIKE 'osv.coverage.%'").run();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("live_skipped is a live count (TCS-130 item 3)", () => {
  it("withdrawn + MAL in live_skipped: 2 stored, 1 MAL, 1 withdrawn on OSV -> skipped 2, missing 0, one withdrawn check row", async () => {
    await config(["npm"]);
    await backfillRow("npm", 2, 0);
    await put(doc("npm", "tcs130-a", "GHSA-tcs1-3000-0001"));
    await put(doc("npm", "tcs130-b", "GHSA-tcs1-3000-0002"));
    const { fetchFn, vulnCalls } = fakeFetch(
      [rec("GHSA-tcs1-3000-0003", "npm", { withdrawn: "2026-11-01T00:00:00Z" })],
      rows("npm", ["GHSA-tcs1-3000-0001", "GHSA-tcs1-3000-0002", "GHSA-tcs1-3000-0003", "MAL-2026-130001"]),
    );
    expect(await runOsvCoverageCount(env, NOW, fetchFn)).toEqual({ counted: 1 });
    expect(await row("npm")).toMatchObject({ live_stored: 2, live_skipped: 2, live_missing: 0, live_counted_at: NOW.toISOString() });
    expect(await checks()).toEqual([{ ecosystem: "npm", osv_id: "GHSA-tcs1-3000-0003", outcome: "withdrawn", detail: null, checked_at: NOW.toISOString() }]);
    // Only the not-stored, non-MAL id costs an OSV API read.
    expect(vulnCalls()).toEqual([`${FAKE_API_BASE}/v1/vulns/GHSA-tcs1-3000-0003`]);
  });

  it("backfill skipped larger does not raise it: backfill skipped 12,515, 12,182 MAL ids today, 0 withdrawn -> live_skipped 12,182", async () => {
    await config(["PyPI"]);
    await backfillRow("PyPI", 1, 12_515);
    await put(doc("PyPI", "tcs130-p", "PYSEC-tcs130-1"));
    const mal = Array.from({ length: 12_182 }, (_, i) => `MAL-2026-${pad(i)}`);
    const { fetchFn, vulnCalls } = fakeFetch([], rows("PyPI", ["PYSEC-tcs130-1", ...mal]));
    await runOsvCoverageCount(env, NOW, fetchFn);
    expect(await row("PyPI")).toMatchObject({ live_stored: 1, live_skipped: 12_182, live_missing: 0 });
    expect(vulnCalls()).toEqual([]);
  });

  it("negative list: none of these adds to live_skipped; 404 -> not_found row, 503 -> no row and check_errors 1", async () => {
    await config(["npm"]);
    await backfillRow("npm", 0, 0);
    // A withdrawn row of the same id in another ecosystem, and a stale withdrawn row (re-read: now not withdrawn).
    await putCheck("PyPI", "GHSA-tcs1-30ng-0006", "withdrawn", ago(1));
    await putCheck("npm", "GHSA-tcs1-30ng-0007", "withdrawn", ago(31));
    const records = [
      rec("GHSA-tcs1-30ng-0001", "npm", { withdrawn: "" }),
      rec("GHSA-tcs1-30ng-0002", "npm", { summary: "Withdrawn: duplicate of another advisory" }),
      // 0003: no record -> 404. 0004: 503.
      rec("GHSA-tcs1-30ng-0004", "npm"),
      rec("GHSA-tcs1-30ng-0005", "Maven"),
      rec("GHSA-tcs1-30ng-0006", "npm"),
      rec("GHSA-tcs1-30ng-0007", "npm"),
    ];
    const ids = ["0001", "0002", "0003", "0004", "0005", "0006", "0007"].map((n) => `GHSA-tcs1-30ng-${n}`);
    const { fetchFn } = fakeFetch(records, rows("npm", ids), { "GHSA-tcs1-30ng-0004": 503 });
    await runOsvCoverageCount(env, NOW, fetchFn);
    expect(await row("npm")).toMatchObject({ live_stored: 0, live_skipped: 0, live_missing: 7 });
    const by = new Map((await checks()).filter((c) => c.ecosystem === "npm").map((c) => [c.osv_id, c]));
    expect(by.get("GHSA-tcs1-30ng-0001")?.outcome).toBe("gap");
    expect(by.get("GHSA-tcs1-30ng-0002")?.outcome).toBe("gap");
    expect(by.get("GHSA-tcs1-30ng-0003")?.outcome).toBe("not_found");
    expect(by.has("GHSA-tcs1-30ng-0004")).toBe(false);
    expect(by.get("GHSA-tcs1-30ng-0005")).toMatchObject({ outcome: "rejected", detail: "no affected package in a listed ecosystem" });
    expect(by.get("GHSA-tcs1-30ng-0006")?.outcome).toBe("gap");
    expect(by.get("GHSA-tcs1-30ng-0007")).toMatchObject({ outcome: "gap", checked_at: NOW.toISOString() });
    const eco = (summary().ecosystems as Record<string, unknown>[])[0];
    expect(eco).toMatchObject({ ecosystem: "npm", checked: 6, check_errors: 1, missing: 7, skipped: 0 });
  });

  it("dedup before spend: a second run the same day makes 0 OSV API reads; after recheck_days it reads again", async () => {
    await config(["npm"]);
    await backfillRow("npm", 0, 0);
    const { fetchFn, vulnCalls } = fakeFetch([rec("GHSA-tcs1-30dd-0001", "npm"), rec("GHSA-tcs1-30dd-0002", "npm", { withdrawn: "2026-11-01T00:00:00Z" })], rows("npm", ["GHSA-tcs1-30dd-0001", "GHSA-tcs1-30dd-0002"]));
    await runOsvCoverageCount(env, NOW, fetchFn);
    expect(vulnCalls()).toHaveLength(2);
    await runOsvCoverageCount(env, new Date(NOW.getTime() + 3_600_000), fetchFn);
    expect(vulnCalls()).toHaveLength(2);
    expect(await row("npm")).toMatchObject({ live_skipped: 1, live_missing: 1 });
    await runOsvCoverageCount(env, new Date(NOW.getTime() + 31 * DAY), fetchFn);
    expect(vulnCalls()).toHaveLength(4);
  });

  it("cap: 60 unchecked missing ids with check_max_per_ecosystem 40 -> 40 API reads, the rest stay unchecked", async () => {
    await config(["npm"]);
    await backfillRow("npm", 0, 0);
    await setting("osv.coverage.check_max_per_ecosystem", "40");
    const ids = Array.from({ length: 60 }, (_, i) => `GHSA-tcs1-30cp-${pad(i, 4)}`);
    // CSV order is newest first: id i is modified on day 60 - i.
    const csv = ids.map((id, i) => ({ ecosystem: "npm", modified: new Date(Date.UTC(2026, 9, 1) + (60 - i) * DAY).toISOString(), id }));
    const { fetchFn, vulnCalls } = fakeFetch(ids.map((id) => rec(id, "npm")).map((r) => ({ ...r, affected: [] })), csv);
    await runOsvCoverageCount(env, NOW, fetchFn);
    expect(vulnCalls()).toHaveLength(40);
    expect(vulnCalls()[0]).toBe(`${FAKE_API_BASE}/v1/vulns/${ids[0]}`);
    expect(await row("npm")).toMatchObject({ live_missing: 60 });
    expect((await checks()).length).toBe(40);
    const eco = (summary().ecosystems as Record<string, unknown>[])[0];
    expect(eco).toMatchObject({ checked: 40, missing: 60 });
  });
});

describe("missing sample (TCS-130 item 1)", () => {
  it("7 missing ids -> live_missing 7, a sample of 5 {id, cause}; GET /v1/status shows the same", async () => {
    await config(["npm"]);
    await backfillRow("npm", 1, 0);
    await put(doc("npm", "tcs130-s", "GHSA-tcs1-30ms-0000"));
    const ids = Array.from({ length: 7 }, (_, i) => `GHSA-tcs1-30ms-${pad(i + 1, 4)}`);
    const csv = ["GHSA-tcs1-30ms-0000", ...ids].map((id, i) => ({ ecosystem: "npm", modified: new Date(Date.UTC(2026, 10, 30) - i * DAY).toISOString(), id }));
    // 0001: a gap (OSV has it, we do not). 0002: 404. 0003..0007: rejected (no npm package).
    const records = [rec(ids[0], "npm"), ...ids.slice(2).map((id) => rec(id, "Maven"))];
    const { fetchFn } = fakeFetch(records, csv);
    await runOsvCoverageCount(env, NOW, fetchFn);
    const r = await row("npm");
    expect(r).toMatchObject({ live_stored: 1, live_skipped: 0, live_missing: 7 });
    const sample = JSON.parse(r?.live_missing_sample ?? "null") as { id: string; cause: string }[];
    expect(sample).toEqual([
      { id: ids[0], cause: "gap" },
      { id: ids[1], cause: "not_found" },
      { id: ids[2], cause: "rejected" },
      { id: ids[3], cause: "rejected" },
      { id: ids[4], cause: "rejected" },
    ]);
    const res = await get("/v1/status", "203.0.113.130");
    expect(res.status).toBe(200);
    const s = (await res.json()) as { coverage: { ecosystem: string; live_missing: number | null; live_missing_sample: unknown }[] };
    const npm = s.coverage.find((c) => c.ecosystem === "npm");
    expect(npm?.live_missing).toBe(7);
    expect(npm?.live_missing_sample).toEqual(sample);
    const node = s.coverage.find((c) => c.ecosystem === "node");
    expect(node).toMatchObject({ live_missing: null, live_missing_sample: null });
  });
});

describe("bounded count (TCS-130 item 5)", () => {
  it("chunks: 2,500 ids with chunk_ids 1000 -> 3 chunk statements; the summary has ms and statements per ecosystem", async () => {
    await config(["npm"]);
    await backfillRow("npm", 0, 0);
    await setting("osv.coverage.chunk_ids", "1000");
    const ids = Array.from({ length: 2500 }, (_, i) => `GHSA-tcs1-30ch-${pad(i)}`);
    const ins: D1PreparedStatement[] = ids.map((id, i) =>
      env.DB.prepare("INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json, cursor) VALUES (?, 'npm', 'c', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', '{}', ?)").bind(`tcs130ch${i}`, 7_000_000 + i),
    );
    const src: D1PreparedStatement[] = ids.map((id, i) => env.DB.prepare("INSERT INTO advisory_sources (source, source_id, advisory_id) VALUES ('osv', ?, ?)").bind(id, `tcs130ch${i}`));
    for (let i = 0; i < ins.length; i += 500) await env.DB.batch([...ins.slice(i, i + 500), ...src.slice(i, i + 500)]);
    const { fetchFn, vulnCalls } = fakeFetch([], rows("npm", ids));
    const spy = chunkSpy(env);
    await runOsvCoverageCount(spy.env, NOW, fetchFn);
    expect(spy.state.calls).toBe(3);
    expect(vulnCalls()).toEqual([]);
    expect(await row("npm")).toMatchObject({ live_stored: 2500, live_missing: 0 });
    const s = summary();
    const eco = (s.ecosystems as Record<string, unknown>[])[0];
    expect(eco.ecosystem).toBe("npm");
    expect(typeof eco.ms).toBe("number");
    expect(eco.statements).toBe(3);
    expect(eco.ids).toBe(2500);
  });

  it("overload retried: chunk 2 throws the D1 overload error once -> the count is still right", async () => {
    await config(["npm"], { d1_retry_base_ms: 1 });
    await backfillRow("npm", 0, 0);
    await setting("osv.coverage.chunk_ids", "2");
    const ids = ["GHSA-tcs1-30ov-0001", "GHSA-tcs1-30ov-0002", "GHSA-tcs1-30ov-0003", "GHSA-tcs1-30ov-0004", "GHSA-tcs1-30ov-0005"];
    for (const id of ids) await put(doc("npm", `tcs130-${id.slice(-4)}`, id));
    const { fetchFn } = fakeFetch([], rows("npm", ids));
    const spy = chunkSpy(env, [2]);
    expect(await runOsvCoverageCount(spy.env, NOW, fetchFn)).toEqual({ counted: 1 });
    // 3 chunks, plus the one failed attempt.
    expect(spy.state.calls).toBe(4);
    expect(await row("npm")).toMatchObject({ live_stored: 5, live_missing: 0, live_counted_at: NOW.toISOString() });
  });

  it("release keys: an id stored only as X#Debian:12/c counts as stored; X-1 is not counted by X's range", async () => {
    await config(["Debian"]);
    await backfillRow("Debian", 0, 0);
    await put(doc("Debian", "tcs130-c", "DSA-tcs130-1#Debian:12/tcs130-c"));
    await put(doc("Debian", "tcs130-d", "DSA-tcs130-1-1"));
    const { fetchFn } = fakeFetch([], rows("Debian", ["DSA-tcs130-1", "DSA-tcs130-2"]));
    await runOsvCoverageCount(env, NOW, fetchFn);
    // DSA-tcs130-1 is stored (release key). DSA-tcs130-2 is missing. DSA-tcs130-1-1 is not in the CSV.
    expect(await row("Debian")).toMatchObject({ live_stored: 1, live_missing: 1 });
    // Without the release key, DSA-tcs130-1 is missing: the range does not match DSA-tcs130-1-1.
    await env.DB.prepare("DELETE FROM advisory_sources WHERE source_id = 'DSA-tcs130-1#Debian:12/tcs130-c'").run();
    await runOsvCoverageCount(env, new Date(NOW.getTime() + 1000), fetchFn);
    expect(await row("Debian")).toMatchObject({ live_stored: 0, live_missing: 2 });
  });

  it("72,000 Debian advisories with 3 source rows each: ceil(72000/1000) chunk statements, all stored, every plan names an index", async () => {
    await config(["Debian", "npm"]);
    await backfillRow("Debian", 72_000, 0);
    await backfillRow("npm", 1000, 0);
    // INSERT ... SELECT over a recursive CTE: no per-row loop.
    const seq = "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 71999)";
    await env.DB.prepare(
      `${seq} INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json, cursor) SELECT 'tcs130deb' || i, 'Debian', 'c', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', '{}', 8000000 + i FROM n`,
    ).run();
    await env.DB.prepare(
      `${seq} INSERT INTO advisory_sources (source, source_id, advisory_id) SELECT 'osv', 'DSA-tcs130-' || printf('%06d', i), 'tcs130deb' || i FROM n`,
    ).run();
    await env.DB.prepare(
      `${seq} INSERT INTO advisory_sources (source, source_id, advisory_id) SELECT 'osv', 'DSA-tcs130-' || printf('%06d', i) || '#Debian:' || r.v || '/c', 'tcs130deb' || i FROM n CROSS JOIN (SELECT 11 AS v UNION ALL SELECT 12) r`,
    ).run();
    const npmSeq = "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999)";
    await env.DB.prepare(
      `${npmSeq} INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json, cursor) SELECT 'tcs130npm' || i, 'npm', 'c', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', '{}', 9000000 + i FROM n`,
    ).run();
    await env.DB.prepare(`${npmSeq} INSERT INTO advisory_sources (source, source_id, advisory_id) SELECT 'osv', 'GHSA-tcs130-' || i, 'tcs130npm' || i FROM n`).run();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM advisory_sources").first<{ n: number }>()).toEqual({ n: 217_000 });

    const debIds = Array.from({ length: 72_000 }, (_, i) => `DSA-tcs130-${pad(i)}`);
    const npmIds = Array.from({ length: 1000 }, (_, i) => `GHSA-tcs130-${i}`);
    const { fetchFn, vulnCalls } = fakeFetch([], [...rows("Debian", debIds), ...rows("npm", npmIds)]);
    const spy = chunkSpy(env);
    await runOsvCoverageCount(spy.env, NOW, fetchFn);
    expect(spy.state.calls).toBe(Math.ceil(72_000 / 1000) + 1);
    expect(vulnCalls()).toEqual([]);
    expect(await row("Debian")).toMatchObject({ live_stored: 72_000, live_missing: 0, live_skipped: 0 });
    expect(await row("npm")).toMatchObject({ live_stored: 1000, live_missing: 0 });
    const ecos = summary().ecosystems as Record<string, unknown>[];
    expect(ecos.find((e) => e.ecosystem === "Debian")).toMatchObject({ statements: 72, ids: 72_000, stored: 72_000 });

    const chunk = JSON.stringify(debIds.slice(0, 1000));
    for (const phase of ["before ANALYZE", "after ANALYZE"]) {
      if (phase === "after ANALYZE") await env.DB.prepare("ANALYZE").run();
      const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${CHUNK_SQL}`).bind(chunk, "Debian").all<{ detail: string }>()).results.map((r) => r.detail);
      const all = `${phase}: ${plan.join(" | ")}`;
      expect(plan.some((d) => /SEARCH s USING (COVERING )?INDEX sqlite_autoindex_advisory_sources_1 \(source=\? AND source_id=\?\)/.test(d)), all).toBe(true);
      expect(plan.some((d) => /SEARCH s USING (COVERING )?INDEX sqlite_autoindex_advisory_sources_1 \(source=\? AND source_id>\? AND source_id<\?\)/.test(d)), all).toBe(true);
      expect(plan.some((d) => /SEARCH a USING INDEX sqlite_autoindex_advisories_1 \(id=\?\)/.test(d)), all).toBe(true);
      expect(plan.some((d) => /SEARCH c USING INDEX sqlite_autoindex_osv_id_checks_1 \(ecosystem=\? AND osv_id=\?\)/.test(d)), all).toBe(true);
      expect(plan.filter((d) => d.startsWith("SCAN") && !/^SCAN j VIRTUAL TABLE/.test(d)), all).toEqual([]);
      const ret = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${CHECK_RETENTION_SQL}`).bind(ago(180), 1000).all<{ detail: string }>()).results.map((r) => r.detail);
      expect(ret.some((d) => /idx_osv_id_checks_checked_at/.test(d)), `${phase}: ${ret.join(" | ")}`).toBe(true);
      expect(ret.filter((d) => /^SCAN osv_id_checks\b/.test(d) && !/idx_osv_id_checks_checked_at/.test(d)), ret.join(" | ")).toEqual([]);
      const del = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${CHECK_DELETE_STORED_SQL}`).bind("Debian", chunk).all<{ detail: string }>()).results.map((r) => r.detail);
      expect(del.some((d) => /SEARCH osv_id_checks USING (COVERING )?INDEX sqlite_autoindex_osv_id_checks_1 \(ecosystem=\? AND osv_id=\?\)/.test(d)), `${phase}: ${del.join(" | ")}`).toBe(true);
      expect(del.filter((d) => /^SCAN osv_id_checks\b/.test(d)), del.join(" | ")).toEqual([]);
    }
  }, 120_000);
});

describe("ledger retention (TCS-130)", () => {
  it("a check row for an id now stored is deleted; a 181-day-old row is deleted; a 10-day-old row stays", async () => {
    await config(["npm"]);
    await backfillRow("npm", 1, 0);
    await put(doc("npm", "tcs130-r", "GHSA-tcs1-30rt-0001"));
    await putCheck("npm", "GHSA-tcs1-30rt-0001", "gap", ago(2));
    await putCheck("npm", "GHSA-tcs1-30rt-0009", "not_found", ago(181));
    await putCheck("npm", "GHSA-tcs1-30rt-0002", "withdrawn", ago(10));
    const { fetchFn, vulnCalls } = fakeFetch([], rows("npm", ["GHSA-tcs1-30rt-0001", "GHSA-tcs1-30rt-0002"]));
    await runOsvCoverageCount(env, NOW, fetchFn);
    expect((await checks()).map((c) => c.osv_id)).toEqual(["GHSA-tcs1-30rt-0002"]);
    expect(vulnCalls()).toEqual([]);
    expect(await row("npm")).toMatchObject({ live_stored: 1, live_skipped: 1, live_missing: 0 });
    expect(summary().checks_deleted).toBe(2);
  });
});

describe("the daily cron 41 4 * * * (production entry point)", () => {
  it("worker.scheduled writes live_skipped from the MAL ids and the withdrawn ids OSV reports, not the backfill figure", async () => {
    await config(["npm"]);
    await backfillRow("npm", 1, 500);
    await put(doc("npm", "tcs130-e", "GHSA-tcs1-30e2-0001"));
    const { fetchFn } = fakeFetch([rec("GHSA-tcs1-30e2-0002", "npm", { withdrawn: "2026-11-01T00:00:00Z" })], rows("npm", ["GHSA-tcs1-30e2-0001", "GHSA-tcs1-30e2-0002", "MAL-2026-130100"]));
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchFn);
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: DELIVERY_RETENTION_CRON, scheduledTime: NOW.getTime() }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await row("npm")).toMatchObject({ live_stored: 1, live_skipped: 2, live_missing: 0 });
  });
});
