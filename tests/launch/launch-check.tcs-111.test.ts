import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildZip, jsonEntry, osvRecord } from "../backfill/zip-fixture.tcs-32";
import { type LocalWorker, startLocalWorker } from "./local-worker.tcs-14";

// TCS-111: cov-count in scripts/launch-check.sh compares OSV's live id list with
// the live stored and live skipped counts of /v1/status coverage (the daily
// count job, src/cron/osv-coverage-count.ts), not with the counters of the
// one-time backfill run. The real worker runs in Miniflare; OSV is a local
// fake. Every id and record is SYNTHETIC. Only the cov-count lines are
// asserted, so the CLI is `true` (cli-connect FAILs).
const ROOT = join(import.meta.dirname, "..", "..");
const TOKEN = "tok-fixture-launch-111";
const ids = (n: number) => Array.from({ length: n }, (_, i) => `GHSA-tcs1-11np-${String(i).padStart(4, "0")}`);
// The OSV GCS layout: <eco>/modified_id.csv has "<modified>,<id>" lines.
const csvOf = (list: string[]) => list.map((id) => `2026-10-01T00:00:00Z,${id}`).join("\n") + "\n";

const E2E = [
  osvRecord("GHSA-tcs1-11e2-0001", "npm", "tcs111-a", { published: "2021-01-01T00:00:00Z" }),
  osvRecord("GHSA-tcs1-11e2-0002", "npm", "tcs111-b", { published: "2021-01-01T00:00:00Z" }),
  osvRecord("GHSA-tcs1-11e2-0003", "npm", "tcs111-c", { published: "2021-01-01T00:00:00Z" }),
  osvRecord("MAL-2026-11101", "npm", "tcs111-malware"),
];

let osv: Server;
let osvBase = "";
const files = new Map<string, Uint8Array | string>();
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
  files.set("/npm/modified_id.csv", csvOf(ids(200)));
  // The worker's own fetches to the local OSV fake (the count job reads csv_base).
  w = await startLocalWorker({
    text: { IMPORT_TOKEN: TOKEN },
    outbound: (url) => (url.startsWith(`${osvBase}/`) ? fetch(url) : undefined),
  });
  await w.db.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(JSON.stringify({ ecosystems: ["npm"], csv_base: osvBase })).run();
});
afterEach(async () => {
  await w.dispose();
});

// A backfill row as POST /v1/internal/import writes it, plus the live columns of the count job.
async function seed(row: { imported: number; skipped: number; live_stored: number | null; live_skipped: number | null }): Promise<void> {
  await w.db
    .prepare(
      "INSERT INTO backfill (ecosystem, started_at, done_at, imported, unchanged, skipped, last_id, coverage_since, live_stored, live_skipped, live_counted_at) VALUES ('npm', '2026-10-23T00:00:00Z', '2026-10-23T01:00:00Z', ?, 0, ?, 'GHSA-zzzz', '2022-01-01T00:00:00Z', ?, ?, ?)",
    )
    // TCS-130: cov-count FAILs a live count older than 36 hours, so the count is 1 hour old.
    .bind(row.imported, row.skipped, row.live_stored, row.live_skipped, new Date(Date.now() - 3_600_000).toISOString())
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

describe("launch-check.sh cov-count uses the live stored and skipped counts (TCS-111)", () => {
  it("backfill imported 100, live stored 190 of 200 OSV ids: passes, 190 of 200", async () => {
    await seed({ imported: 100, skipped: 0, live_stored: 190, live_skipped: 0 });
    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: npm 190 of 200 (200 OSV ids, 0 skipped, needs 90%; backfill imported 100)");
    expect(covLines(r.out), r.out).toContain("ok cov-count");
  });

  it("the same fixture with live stored 150 FAILs and prints both numbers, exit 1", async () => {
    await seed({ imported: 100, skipped: 0, live_stored: 150, live_skipped: 0 });
    const r = await launch();
    expect(r.out).toContain("cov-count: npm 150 of 200 (200 OSV ids, 0 skipped, needs 90%; backfill imported 100)");
    expect(r.out).toMatch(/FAIL cov-count: .*npm 150 of 200 \(backfill 100\)/);
    expect(r.out).not.toContain("ok cov-count");
    expect(r.code).toBe(1);
  });

  it("no live count FAILs by name, even with a full backfill (never falls back to imported)", async () => {
    await seed({ imported: 200, skipped: 0, live_stored: null, live_skipped: null });
    const r = await launch();
    expect(r.out).toMatch(/FAIL cov-count: .*npm \(no live count in \/v1\/status\)/);
    expect(r.out).not.toContain("ok cov-count");
    expect(r.code).toBe(1);
  });

  it("the backfill skipped count is not used: backfill skipped 50, live skipped 0, live stored 160 FAILs 160 of 200", async () => {
    await seed({ imported: 160, skipped: 50, live_stored: 160, live_skipped: 0 });
    const r = await launch();
    expect(r.out).toContain("cov-count: npm 160 of 200 (200 OSV ids, 0 skipped, needs 90%; backfill imported 160)");
    expect(r.out).toMatch(/FAIL cov-count: .*npm 160 of 200 \(backfill 160\)/);
    expect(r.code).toBe(1);
  });

  it("end to end: backfill, then the daily 41 4 * * * cron counts; cov-count reads npm 3 of 3", async () => {
    files.set("/npm/all.zip", await buildZip(E2E.map((x) => jsonEntry(x))));
    files.set("/npm/modified_id.csv", csvOf(E2E.map((r) => String(r.id))));
    // The command line of .github/workflows/backfill.yml.
    const b = await run("node", ["scripts/backfill/run.mjs", "--ecosystem", "npm", "--batch", "500"], { TOCSIN_URL: w.url, IMPORT_TOKEN: TOKEN, OSV_BASE: osvBase });
    expect(b.code, b.out).toBe(0);
    const worker = await w.mf.getWorker();
    await worker.scheduled({ cron: "41 4 * * *", scheduledTime: new Date() });

    const res = await fetch(`${w.url}/v1/status`);
    const s = (await res.json()) as { coverage: { ecosystem: string; live_stored: number | null; live_skipped: number | null; live_counted_at: string | null }[] };
    const npm = s.coverage.find((c) => c.ecosystem === "npm");
    expect(npm?.live_stored).toBe(3);
    expect(npm?.live_skipped).toBe(1);
    expect(typeof npm?.live_counted_at).toBe("string");

    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: npm 3 of 3 (4 OSV ids, 1 skipped, needs all; backfill imported 3)");
    expect(covLines(r.out), r.out).toContain("ok cov-count");
    expect(w.unknownUrls).toEqual([]);
  });
});
