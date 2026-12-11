// TCS-111: the daily live coverage job. It counts the distinct OSV records
// stored per ecosystem and the skip-prefix ids (MAL-) in OSV's
// modified_id.csv, and stores one summary in KV for GET /v1/status.
// The fetch is an injected fake that throws on an unknown URL: 0 network calls
// (test 6 points csv_base at a closed local port and drives the real cron).
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { LIVE_COVERAGE_KEY, LIVE_STORED_SQL, type LiveCoverage, runLiveCoverage } from "../../src/cron/osv-live-coverage";
import { DELIVERY_RETENTION_CRON, LIVE_COVERAGE_CRON } from "../../src/cron/run";

const BASE = "https://osv-fake.tcs111.test";
let n = 0;
const uid = (p: string) => `tcs111_${p}_${Date.now().toString(36)}_${(n++).toString(36)}`;

async function osvConfig(cfg: Record<string, unknown> | string): Promise<void> {
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(typeof cfg === "string" ? cfg : JSON.stringify(cfg)).run();
}

// One advisory row and its source rows (the shape upsertAdvisory writes).
async function stored(ecosystem: string, sources: { source: string; source_id: string }[]): Promise<void> {
  const id = uid("adv");
  await env.DB.prepare(
    "INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json) VALUES (?, ?, 'pkg', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}')",
  )
    .bind(id, ecosystem)
    .run();
  for (const s of sources) {
    await env.DB.prepare("INSERT INTO advisory_sources (source, source_id, advisory_id) VALUES (?, ?, ?)").bind(s.source, s.source_id, id).run();
  }
}

function fakeFetch(files: Record<string, string | number>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!Object.hasOwn(files, url)) throw new Error(`fake: unknown URL ${url}`);
    const body = files[url];
    return typeof body === "number" ? new Response("err", { status: body }) : new Response(body, { status: 200 });
  }) as typeof fetch;
}
const csvUrl = (eco: string) => `${BASE}/${encodeURIComponent(eco)}/modified_id.csv`;
const lines = (ids: string[]) => ids.map((id) => `2026-12-01T00:00:00Z,${id}`).join("\n") + "\n";
const summary = async () => JSON.parse((await env.CURSORS.get(LIVE_COVERAGE_KEY)) ?? "null") as LiveCoverage | null;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await env.DB.prepare("DELETE FROM advisory_sources").run();
  await env.DB.prepare("DELETE FROM advisories").run();
  await env.CURSORS.delete(LIVE_COVERAGE_KEY);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("live coverage job (TCS-111)", () => {
  it("1. stored counts distinct bare OSV ids per ecosystem; a nvd row is not counted", async () => {
    await osvConfig({ ecosystems: ["npm", "Debian"], csv_base: BASE });
    const a = uid("GHSA-a");
    const b = uid("GHSA-b");
    const c = uid("DSA-c");
    await stored("npm", [{ source: "osv", source_id: a }]);
    await stored("npm", [{ source: "osv", source_id: b }]);
    await stored("npm", [{ source: "osv", source_id: `${b}#npm/other` }]);
    await stored("Debian", [{ source: "osv", source_id: c }]);
    await stored("Debian", [{ source: "osv", source_id: `${c}#Debian:11/x` }]);
    await stored("Debian", [{ source: "osv", source_id: `${c}#Debian:12/x` }]);
    await stored("npm", [{ source: "nvd", source_id: uid("CVE") }]);

    const now = new Date("2026-12-11T05:53:00.000Z");
    const s = await runLiveCoverage(env, now, fakeFetch({ [csvUrl("npm")]: lines([a, b]), [csvUrl("Debian")]: lines([c]) }));
    expect(s.ecosystems.npm).toEqual({ stored: 2, prefix_skipped: 0, at: now.toISOString() });
    expect(s.ecosystems.Debian).toEqual({ stored: 1, prefix_skipped: 0, at: now.toISOString() });
    expect(await summary()).toEqual(s);
  });

  it("2. prefix count: 5 ids, 3 MAL-, with an empty line and a CRLF line", async () => {
    await osvConfig({ ecosystems: ["npm"], csv_base: BASE });
    const body = "2026-12-01T00:00:00Z,MAL-2026-1\r\n\n2026-12-01T00:00:00Z,GHSA-x\n2026-12-01T00:00:00Z,MAL-2026-2\r\n2026-12-01T00:00:00Z,GHSA-y\n2026-12-01T00:00:00Z,MAL-2026-3";
    const s = await runLiveCoverage(env, new Date(), fakeFetch({ [csvUrl("npm")]: body }));
    expect(s.ecosystems.npm.prefix_skipped).toBe(3);
  });

  it("3. an enabled ecosystem with no stored row has stored 0", async () => {
    await osvConfig({ ecosystems: ["Hex"], csv_base: BASE });
    const s = await runLiveCoverage(env, new Date(), fakeFetch({ [csvUrl("Hex")]: lines(["GHSA-h"]) }));
    expect(s.ecosystems.Hex).toEqual({ stored: 0, prefix_skipped: 0, at: expect.any(String) });
  });

  it("4. one CSV answers 500: the job rejects; that ecosystem keeps its previous count and at, the other is new", async () => {
    await osvConfig({ ecosystems: ["npm", "PyPI"], csv_base: BASE });
    const day1 = new Date("2026-12-10T05:53:00.000Z");
    await runLiveCoverage(env, day1, fakeFetch({ [csvUrl("npm")]: lines(["MAL-1", "MAL-2"]), [csvUrl("PyPI")]: lines(["MAL-3"]) }));
    await stored("npm", [{ source: "osv", source_id: uid("GHSA-n") }]);

    const day2 = new Date("2026-12-11T05:53:00.000Z");
    await expect(runLiveCoverage(env, day2, fakeFetch({ [csvUrl("npm")]: 500, [csvUrl("PyPI")]: lines(["MAL-3", "MAL-4"]) }))).rejects.toThrow(/npm .*500/);
    const s = await summary();
    expect(s?.ecosystems.npm).toEqual({ stored: 1, prefix_skipped: 2, at: day1.toISOString() });
    expect(s?.ecosystems.PyPI).toEqual({ stored: 0, prefix_skipped: 2, at: day2.toISOString() });
  });

  it("4b. a CSV failure with no earlier summary leaves prefix_skipped and at null, never 0", async () => {
    await osvConfig({ ecosystems: ["npm"], csv_base: BASE });
    await expect(runLiveCoverage(env, new Date(), fakeFetch({ [csvUrl("npm")]: 404 }))).rejects.toThrow();
    expect((await summary())?.ecosystems.npm).toEqual({ stored: 0, prefix_skipped: null, at: null });
  });

  it("5. an osv config that is not JSON: no put, the job rejects", async () => {
    await osvConfig("{not json");
    await expect(runLiveCoverage(env, new Date(), fakeFetch({}))).rejects.toThrow();
    expect(await summary()).toBeNull();
  });

  it("6. runCron with LIVE_COVERAGE_CRON writes the stored figures to KV and rejects when the CSV cannot be read", async () => {
    await osvConfig({ ecosystems: ["npm"], csv_base: "http://127.0.0.1:9" });
    await stored("npm", [{ source: "osv", source_id: uid("GHSA-r") }]);
    const ctx = createExecutionContext();
    const now = Date.now();
    await expect(worker.scheduled(createScheduledController({ cron: LIVE_COVERAGE_CRON, scheduledTime: now }), env, ctx)).rejects.toThrow(/live-coverage/);
    await waitOnExecutionContext(ctx);
    expect((await summary())?.ecosystems.npm).toEqual({ stored: 1, prefix_skipped: null, at: null });
  });

  it("6b. the daily retention cron does not run the job", async () => {
    await osvConfig({ ecosystems: ["npm"], csv_base: "http://127.0.0.1:9" });
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: DELIVERY_RETENTION_CRON, scheduledTime: Date.now() }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await summary()).toBeNull();
  });

  it("7. EXPLAIN QUERY PLAN at 10,000 advisories and 12,000 osv source rows: primary keys, no SCAN of advisories", async () => {
    const adv = env.DB.prepare(
      "INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json) VALUES (?, ?, 'pkg', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}')",
    );
    const src = env.DB.prepare("INSERT INTO advisory_sources (source, source_id, advisory_id) VALUES (?, ?, ?)");
    const ecos = ["npm", "PyPI", "Go", "Debian", "Alpine"];
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 10_000; i++) {
      const id = `tcs111_eqp_${i}`;
      stmts.push(adv.bind(id, ecos[i % ecos.length]));
      stmts.push(src.bind("osv", `GHSA-eqp-${i}`, id));
      if (i < 2_000) stmts.push(src.bind("osv", `GHSA-eqp-${i}#npm/extra`, id));
      if (i < 1_000) stmts.push(src.bind("nvd", `CVE-eqp-${i}`, id));
    }
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));

    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${LIVE_STORED_SQL}`).all<{ detail: string }>();
    const detail = plan.results.map((r) => r.detail).join("\n");
    expect(detail).toMatch(/SEARCH s USING (COVERING )?INDEX sqlite_autoindex_advisory_sources_1 \(source=\?\)/);
    expect(detail).toMatch(/SEARCH a USING INDEX sqlite_autoindex_advisories_1 \(id=\?\)/);
    expect(detail).not.toMatch(/SCAN a\b/);
    expect(detail).not.toMatch(/SCAN advisories/);

    const counts = await env.DB.prepare(LIVE_STORED_SQL).all<{ ecosystem: string; stored: number }>();
    expect(Object.fromEntries(counts.results.map((r) => [r.ecosystem, r.stored]))).toEqual({ npm: 2_000, PyPI: 2_000, Go: 2_000, Debian: 2_000, Alpine: 2_000 });
  });
});
