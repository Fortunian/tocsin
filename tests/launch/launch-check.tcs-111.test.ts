import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// TCS-111: cov-count in scripts/launch-check.sh reads the live coverage
// figures of /v1/status (`live_stored`, `live_skipped`), not the frozen
// backfill `imported`. One local Node fake serves /v1/status (the fixture
// JSON of each test) and OSV's <eco>/modified_id.csv. Every id and number
// is SYNTHETIC. Only the cov-count lines are asserted, so the CLI is `true`
// and the other checks FAIL against the fake.
const ROOT = join(import.meta.dirname, "..", "..");

interface Row {
  ecosystem: string;
  imported: number | null;
  skipped: number | null;
  live_stored: number | null;
  live_skipped: number | null;
  live_at: string | null;
}

let status: { sources: unknown[]; cursor: number; coverage: Row[] } = { sources: [], cursor: 0, coverage: [] };
const csv = new Map<string, string>();
let server: Server;
let base = "";

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(5, "0")}`);
const csvOf = (list: string[]) => list.map((id) => `2026-12-01T00:00:00Z,${id}`).join("\n") + "\n";

function row(ecosystem: string, imported: number, live_stored: number | null, live_skipped: number | null, skipped = 0): Row {
  return { ecosystem, imported, skipped, live_stored, live_skipped, live_at: live_stored === null ? null : "2026-12-11T05:53:00.000Z" };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/v1/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(status));
      return;
    }
    const body = csv.get(req.url ?? "");
    if (body === undefined) {
      res.writeHead(404);
      res.end("fake: not found");
      return;
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

function launch(): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn("bash", ["scripts/launch-check.sh"], {
      cwd: ROOT,
      env: { ...process.env, BASE_URL: base, OSV_BASE: base, TOCSIN_CLI: "true", COVERAGE_CHECK: "1" },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out }));
  });
}

const covLines = (out: string) => out.split("\n").filter((l) => /cov-count/.test(l));

describe("launch-check.sh cov-count reads the live coverage figures (TCS-111)", () => {
  it("live stored 190 of 200 passes while the backfill imported is 100", async () => {
    csv.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-npm", 200)));
    status = { sources: [], cursor: 0, coverage: [row("npm", 100, 190, 0)] };
    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: npm 190 of 200 (200 OSV ids, 0 skipped, backfill 100, needs 90%)");
    expect(covLines(r.out), r.out).toContain("ok cov-count");
  });

  it("live stored 150 of 200 FAILs and prints the live and the backfill numbers", async () => {
    csv.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-npm", 200)));
    status = { sources: [], cursor: 0, coverage: [row("npm", 100, 150, 0)] };
    const r = await launch();
    expect(covLines(r.out), r.out).toContain("cov-count: npm 150 of 200 (200 OSV ids, 0 skipped, backfill 100, needs 90%)");
    expect(r.out).toMatch(/FAIL cov-count: .*npm 150 of 200 \(backfill 100\)/);
    expect(covLines(r.out)).not.toContain("ok cov-count");
    expect(r.code).toBe(1);
  });

  it("a null live_stored FAILs by name, never read as 0 or as the backfill figure", async () => {
    csv.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-npm", 200)));
    status = { sources: [], cursor: 0, coverage: [row("npm", 200, null, null)] };
    const r = await launch();
    expect(r.out).toMatch(/FAIL cov-count: .*npm \(no live count in \/v1\/status\)/);
    expect(covLines(r.out)).not.toContain("ok cov-count");
    expect(r.code).toBe(1);
  });

  it("a null live_skipped with a live_stored FAILs by name", async () => {
    csv.set("/npm/modified_id.csv", csvOf(ids("GHSA-tcs111-npm", 200)));
    status = { sources: [], cursor: 0, coverage: [{ ...row("npm", 200, 200, 0), live_skipped: null }] };
    const r = await launch();
    expect(r.out).toMatch(/FAIL cov-count: .*npm \(no live count in \/v1\/status\)/);
    expect(covLines(r.out)).not.toContain("ok cov-count");
  });

  it("skip math: 1,000 OSV ids, 800 MAL- skipped live: 190 of 200 passes, 179 of 200 FAILs at 90%", async () => {
    csv.set("/npm/modified_id.csv", csvOf([...ids("MAL-2026", 800), ...ids("GHSA-tcs111-npm", 200)]));
    status = { sources: [], cursor: 0, coverage: [row("npm", 7, 190, 800, 300)] };
    const pass = await launch();
    expect(covLines(pass.out), pass.out).toContain("cov-count: npm 190 of 200 (1000 OSV ids, 800 skipped, backfill 7, needs 90%)");
    expect(covLines(pass.out), pass.out).toContain("ok cov-count");

    status = { sources: [], cursor: 0, coverage: [row("npm", 7, 179, 800, 300)] };
    const near = await launch();
    expect(near.out).toMatch(/FAIL cov-count: .*npm 179 of 200 \(backfill 7\)/);

    status = { sources: [], cursor: 0, coverage: [row("npm", 7, 180, 800, 300)] };
    const edge = await launch();
    expect(covLines(edge.out), edge.out).toContain("ok cov-count");
  });

  it("an ecosystem under 50 OSV ids needs every non-skipped id: Pub 12 of 12 passes, 11 of 12 FAILs", async () => {
    csv.set("/Pub/modified_id.csv", csvOf(ids("GHSA-tcs111-pub", 14)));
    status = { sources: [], cursor: 0, coverage: [row("Pub", 12, 12, 2, 2)] };
    const pass = await launch();
    expect(covLines(pass.out), pass.out).toContain("cov-count: Pub 12 of 12 (14 OSV ids, 2 skipped, backfill 12, needs all)");
    expect(covLines(pass.out), pass.out).toContain("ok cov-count");

    status = { sources: [], cursor: 0, coverage: [row("Pub", 12, 11, 2, 2)] };
    const short = await launch();
    expect(short.out).toMatch(/FAIL cov-count: .*Pub 11 of 12 \(backfill 12\)/);
  });
});
