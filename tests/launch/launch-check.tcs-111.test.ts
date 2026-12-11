import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// TCS-111: cov-count in scripts/launch-check.sh reads the LIVE figures of
// /v1/status coverage (live_stored, live_skipped, live_at), not the frozen
// backfill `imported`. The ticket fixture: backfill imported 100, live stored
// 190, OSV ids 200, skipped 0 passes; live stored 150 fails and prints both.
// /v1/status and the OSV bucket are local fakes; only cov-count lines are
// asserted, so the CLI is `true` and the other checks are not read.
const ROOT = join(import.meta.dirname, "..", "..");

const csvOf = (ids: string[]) => ids.map((id) => `2026-12-01T00:00:00Z,${id}`).join("\n") + "\n";
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(5, "0")}`);
const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");
const hoursAgo = (h: number) => isoSeconds(new Date(Date.now() - h * 3600_000));

interface Row {
  ecosystem: string;
  imported: number | null;
  skipped: number | null;
  live_stored: number | null;
  live_skipped: number | null;
  live_at: string | null;
}

let server: Server;
let base = "";
let coverage: Row[] = [];
const files = new Map<string, string>();

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/v1/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sources: [], cursor: 0, coverage: coverage.map((c) => ({ since: null, complete: true, ...c })) }));
      return;
    }
    const body = files.get(req.url?.replace(/^\/osv/, "") ?? "");
    if (req.url?.startsWith("/osv/") && body !== undefined) {
      res.writeHead(200);
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end("fake: not found");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

function launch(env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn("bash", ["scripts/launch-check.sh"], {
      cwd: ROOT,
      env: { ...process.env, BASE_URL: base, OSV_BASE: `${base}/osv`, TOCSIN_CLI: "true", COVERAGE_CHECK: "1", ...env },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out }));
  });
}
const covLines = (out: string) => out.split("\n").filter((l) => /cov-count/.test(l));

function npm(fields: Partial<Row>): void {
  coverage = [{ ecosystem: "npm", imported: 100, skipped: 0, live_stored: 190, live_skipped: 0, live_at: hoursAgo(1), ...fields }];
}

describe("launch-check.sh cov-count uses the live figures (TCS-111)", () => {
  it("live stored 190 of 200 passes", async () => {
    files.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-", 200)));
    npm({});
    const r = await launch();
    const lines = covLines(r.out);
    expect(lines.find((l) => l.startsWith("cov-count: npm")), r.out).toMatch(/^cov-count: npm 190 of 200 \(200 OSV ids, 0 skipped, backfill 100, live at \S+, needs 90%\)$/);
    expect(lines, r.out).toContain("ok cov-count");
  });

  it("live stored 150 fails and prints both numbers", async () => {
    files.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-", 200)));
    npm({ live_stored: 150 });
    const r = await launch();
    expect(r.out).toMatch(/cov-count: npm 150 of 200 \(200 OSV ids, 0 skipped, backfill 100, /);
    expect(r.out).toMatch(/FAIL cov-count: .*npm 150 of 200/);
    expect(r.out).not.toContain("ok cov-count");
    expect(r.code).toBe(1);
  });

  it("179 of 200 fails at the default 90 percent", async () => {
    files.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-", 200)));
    npm({ live_stored: 179, imported: 1000 });
    const r = await launch();
    expect(r.out).toMatch(/FAIL cov-count: under the threshold \(90%.*npm 179 of 200/);
    expect(r.code).toBe(1);
  });

  it("live skipped is subtracted: 300 OSV ids, 100 live skipped, 190 stored passes as 190 of 200", async () => {
    files.set("/npm/modified_id.csv", csvOf([...ids("GHSA-tcs111-", 200), ...ids("MAL-2026-", 100)]));
    npm({ live_skipped: 100, skipped: 3 });
    const r = await launch();
    expect(covLines(r.out).join("\n"), r.out).toMatch(/cov-count: npm 190 of 200 \(300 OSV ids, 100 skipped, backfill 100, /);
    expect(covLines(r.out), r.out).toContain("ok cov-count");
  });

  it("small ecosystem needs all: 49 ids, live stored 48 FAILs", async () => {
    coverage = [{ ecosystem: "Pub", imported: 49, skipped: 0, live_stored: 48, live_skipped: 0, live_at: hoursAgo(1) }];
    files.set("/Pub/modified_id.csv", csvOf(ids("GHSA-tcs111p-", 49)));
    const r = await launch();
    expect(r.out).toMatch(/cov-count: Pub 48 of 49 \(49 OSV ids, 0 skipped, backfill 49, live at \S+, needs all\)/);
    expect(r.out).toMatch(/FAIL cov-count: .*Pub 48 of 49/);
    expect(r.code).toBe(1);
  });

  it("no live figure fails: live_stored null with imported 1000 is never read as the backfill", async () => {
    files.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-", 200)));
    npm({ live_stored: null, live_skipped: null, live_at: null, imported: 1000 });
    const r = await launch();
    expect(r.out).toMatch(/FAIL cov-count: .*npm \(no live count in \/v1\/status\)/);
    expect(r.out).not.toContain("ok cov-count");
    expect(r.code).toBe(1);
  });

  it("stale live figure fails: live_at 49 h old FAILs, COV_LIVE_MAX_AGE_HOURS=72 passes", async () => {
    files.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-", 200)));
    const at = hoursAgo(49);
    npm({ live_at: at });
    const r = await launch();
    expect(r.out).toContain(`FAIL cov-count: under the threshold (90%, or all under 50 OSV ids): npm (live count from ${at}, older than 48 h)`);
    expect(r.code).toBe(1);
    const knob = await launch({ COV_LIVE_MAX_AGE_HOURS: "72" });
    expect(covLines(knob.out), knob.out).toContain("ok cov-count");
  });

  it("COV_LIVE_MAX_AGE_HOURS that is not a whole number FAILs preflight", async () => {
    const r = await launch({ COV_LIVE_MAX_AGE_HOURS: "2d" });
    expect(r.out).toContain("FAIL preflight: COV_LIVE_MAX_AGE_HOURS must be a whole number, got '2d'");
    expect(r.code).toBe(1);
  });
});
