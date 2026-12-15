import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type LocalWorker, startLocalWorker } from "./local-worker.tcs-14";

// TCS-130: cov-count in scripts/launch-check.sh reads live_counted_at.
// - A live count older than COV_COUNT_MAX_AGE_HOURS (default 36) FAILs with its age.
// - An "all ids" ecosystem (under COV_SMALL_IDS OSV ids) does not FAIL for an id
//   that OSV modified after the count.
// - A live missing sample (live_missing_sample) is printed on its own line.
// The real worker runs in Miniflare; OSV is a local fake. Every id is SYNTHETIC.
// Only the cov-count lines are asserted, so the CLI is `true` (cli-connect FAILs).
const ROOT = join(import.meta.dirname, "..", "..");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `GHSA-tcs1-${prefix}-${String(i).padStart(4, "0")}`);
// The OSV GCS layout: <eco>/modified_id.csv has "<modified>,<id>" lines, newest first.
const csvOf = (list: { id: string; modified: string }[]) => list.map((r) => `${r.modified},${r.id}`).join("\n") + "\n";
const old = (list: string[]) => list.map((id) => ({ id, modified: "2026-10-01T00:00:00Z" }));

let osv: Server;
let osvBase = "";
const files = new Map<string, string>();
beforeAll(async () => {
  osv = createServer((req, res) => {
    const body = files.get(req.url ?? "");
    if (body === undefined) {
      res.writeHead(404);
      res.end("osv fake: not found");
      return;
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise<void>((done) => osv.listen(0, "127.0.0.1", done));
  osvBase = `http://127.0.0.1:${(osv.address() as AddressInfo).port}`;
  return () => new Promise<void>((done) => osv.close(() => done()));
});

let w: LocalWorker;
beforeEach(async () => {
  files.clear();
  w = await startLocalWorker();
});
afterEach(async () => {
  await w.dispose();
});

async function seed(eco: string, row: { imported: number; live_stored: number; live_skipped: number; live_counted_at: string; sample?: { id: string; cause: string }[] }): Promise<void> {
  await w.db.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(JSON.stringify({ ecosystems: [eco] })).run();
  await w.db
    .prepare(
      "INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped, last_id, coverage_since, live_stored, live_skipped, live_counted_at, live_missing, live_missing_sample) VALUES (?, '2026-10-23T00:00:00Z', '2026-10-23T01:00:00Z', ?, 0, 0, 'GHSA-zzzz', '2022-01-01T00:00:00Z', ?, ?, ?, ?, ?)",
    )
    .bind(eco, row.imported, row.live_stored, row.live_skipped, row.live_counted_at, row.sample ? row.sample.length : 0, row.sample ? JSON.stringify(row.sample) : null)
    .run();
}

function run(cmd: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out }));
  });
}
const launch = (env: Record<string, string> = {}) =>
  run("bash", ["scripts/launch-check.sh"], { BASE_URL: w.url, TOCSIN_CLI: "true", OSV_BASE: osvBase, COVERAGE_CHECK: "1", ...env });
const covLines = (out: string) => out.split("\n").filter((l) => /cov-count/.test(l));

describe("launch-check.sh cov-count reads the age of the live count (TCS-130)", () => {
  it("a live count 37 hours old FAILs with its age, exit 1", async () => {
    files.set("/npm/modified_id.csv", csvOf(old(ids("30np", 200))));
    const counted = iso(Date.now() - 37 * HOUR);
    await seed("npm", { imported: 200, live_stored: 200, live_skipped: 0, live_counted_at: counted });
    const r = await launch();
    expect(r.out).toMatch(/FAIL cov-count: .*npm \(live count is 37 hours old, counted /);
    expect(r.out).toContain(`counted ${counted}; max 36)`);
    expect(r.out).not.toContain("ok cov-count");
    expect(r.code).toBe(1);
  });

  it("a live count 35 hours old with 190 of 200 passes", async () => {
    files.set("/npm/modified_id.csv", csvOf(old(ids("30np", 200))));
    await seed("npm", { imported: 200, live_stored: 190, live_skipped: 0, live_counted_at: iso(Date.now() - 35 * HOUR) });
    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: npm 190 of 200 (200 OSV ids, 0 skipped, needs 90%; backfill imported 200)");
    expect(covLines(r.out), r.out).toContain("ok cov-count");
  });

  it("COV_COUNT_MAX_AGE_HOURS sets the limit: 2 with a 3-hour-old count FAILs", async () => {
    files.set("/npm/modified_id.csv", csvOf(old(ids("30np", 200))));
    await seed("npm", { imported: 200, live_stored: 200, live_skipped: 0, live_counted_at: iso(Date.now() - 3 * HOUR) });
    const r = await launch({ COV_COUNT_MAX_AGE_HOURS: "2" });
    expect(r.out).toMatch(/FAIL cov-count: .*npm \(live count is 3 hours old, counted .*; max 2\)/);
  });

  it("an unreadable live_counted_at FAILs by name", async () => {
    files.set("/npm/modified_id.csv", csvOf(old(ids("30np", 200))));
    await seed("npm", { imported: 200, live_stored: 200, live_skipped: 0, live_counted_at: "yesterday" });
    const r = await launch();
    expect(r.out).toMatch(/FAIL cov-count: .*npm \(no valid live count time: yesterday\)/);
  });

  it("COV_COUNT_MAX_AGE_HOURS=abc gives the knob error of the other knobs", async () => {
    const r = await launch({ COV_COUNT_MAX_AGE_HOURS: "abc" });
    expect(r.out).toContain("FAIL preflight: COV_COUNT_MAX_AGE_HOURS must be a whole number, got 'abc'");
    expect(r.code).toBe(1);
  });
});

describe("an all-ids ecosystem and ids OSV added after the count (TCS-130)", () => {
  // Pub-like: 14 ids, 1 skipped (withdrawn), 12 stored, one id modified after the count.
  const pubIds = ids("30pb", 14);
  const counted = Date.now() - 2 * HOUR;

  it("1 id modified after live_counted_at: passes and says so", async () => {
    const list = [{ id: pubIds[0], modified: iso(counted + HOUR).replace(/\.\d+Z$/, ".123456789Z") }, ...old(pubIds.slice(1))];
    files.set("/Pub/modified_id.csv", csvOf(list));
    await seed("Pub", { imported: 12, live_stored: 12, live_skipped: 1, live_counted_at: iso(counted) });
    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: Pub 12 of 13 (14 OSV ids, 1 skipped, needs all; backfill imported 12; 1 newer than the count)");
    expect(covLines(r.out), r.out).toContain("ok cov-count");
  });

  it("near miss: the same id modified BEFORE live_counted_at FAILs 12 of 13", async () => {
    const list = [{ id: pubIds[0], modified: iso(counted - HOUR) }, ...old(pubIds.slice(1))];
    files.set("/Pub/modified_id.csv", csvOf(list));
    await seed("Pub", { imported: 12, live_stored: 12, live_skipped: 1, live_counted_at: iso(counted) });
    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: Pub 12 of 13 (14 OSV ids, 1 skipped, needs all; backfill imported 12)");
    expect(r.out).toMatch(/FAIL cov-count: .*Pub 12 of 13 \(backfill 12\)/);
    expect(r.code).toBe(1);
  });
});

describe("the live missing sample (TCS-130)", () => {
  it("prints one sample line per ecosystem; the summary line is unchanged", async () => {
    files.set("/npm/modified_id.csv", csvOf(old(ids("30np", 200))));
    await seed("npm", {
      imported: 200,
      live_stored: 190,
      live_skipped: 0,
      live_counted_at: iso(Date.now() - HOUR),
      sample: [
        { id: "GHSA-tcs1-30np-0001", cause: "gap" },
        { id: "GHSA-tcs1-30np-0002", cause: "unchecked" },
      ],
    });
    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: npm 190 of 200 (200 OSV ids, 0 skipped, needs 90%; backfill imported 200)");
    expect(covLines(r.out), r.out).toContain("cov-count: npm missing sample: GHSA-tcs1-30np-0001 (gap), GHSA-tcs1-30np-0002 (unchecked)");
    expect(covLines(r.out), r.out).toContain("ok cov-count");
  });
});
