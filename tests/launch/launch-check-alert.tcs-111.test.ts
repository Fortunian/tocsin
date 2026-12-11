import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

// TCS-111: scripts/launch-check-alert.sh sends one alert per new failure state
// of the nightly launch check, through the harness console alert path
// (POST <HARNESS_CONSOLE_URL>/api/beat, a fleet_alert beat). A local Node fake
// records the POSTs; 0 calls leave the box. Each test has its own state dir.
const ROOT = join(import.meta.dirname, "..", "..");
const TOKEN = "tok-fixture-alert-111";

interface Post {
  url: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}
let posts: Post[] = [];
let answer = 200;
let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      posts.push({ url: req.url ?? "", auth: req.headers.authorization, body: JSON.parse(raw || "{}") as Record<string, unknown> });
      res.writeHead(answer);
      res.end("{}");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

let dir = "";
let runs = 0;
let stateFile = "";
beforeEach(() => {
  posts = [];
  answer = 200;
  dir = mkdtempSync(join(tmpdir(), "tcs111-alert-"));
  // The cache restore of a first run leaves no directory: the script makes it.
  stateFile = join(dir, ".launch-check-state", "fail-state.txt");
});

// The line format of a real red run (scripts/launch-check.sh).
const RED = [
  "ok node-cve",
  "ok php-cve",
  "WARN status: python-runtime has not succeeded yet (no first cron run)",
  "ok status",
  "cov-count: npm 7536 of 11160 (234332 OSV ids, 223159 skipped, backfill 7536, needs 90%)",
  "FAIL cov-count: under the threshold (90%, or all under 50 OSV ids): npm 7536 of 11160 (backfill 7536)",
  "FAIL cov-lodash: POST /v1/check: HTTP 500",
  "launch-check: 6 of 8 passed",
].join("\n");
const GREEN = ["ok node-cve", "ok cov-count", "launch-check: 8 of 8 passed"].join("\n");

function alert(output: string, env: Record<string, string | undefined> = {}): Promise<{ code: number | null; out: string }> {
  const outFile = join(dir, `launch-check-${(runs += 1)}.out`);
  writeFileSync(outFile, output + "\n");
  const full: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, HARNESS_CONSOLE_URL: base, HARNESS_ALERT_TOKEN: TOKEN, RUN_URL: "https://github.com/Fortunian/tocsin/actions/runs/1", ...env })) {
    if (v !== undefined) full[k] = v;
  }
  return new Promise((resolve, reject) => {
    const p = spawn("bash", ["scripts/launch-check-alert.sh", outFile, stateFile], { cwd: ROOT, env: full });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out }));
  });
}

const state = () => (existsSync(stateFile) ? readFileSync(stateFile, "utf8") : null);

describe("launch-check-alert.sh: one alert per new failure state (TCS-111)", () => {
  it("1. 2 FAIL lines and no state: exactly 1 POST of a fleet_alert beat; the state is written", async () => {
    const r = await alert(RED);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("alert: sent (2 FAIL lines)");
    expect(posts).toHaveLength(1);
    const p = posts[0];
    expect(p.url).toBe("/api/beat");
    expect(p.auth).toBe(`Bearer ${TOKEN}`);
    expect(p.body.kind).toBe("fleet_alert");
    expect(p.body.project).toBe("tocsin");
    expect(String(p.body.akey)).toMatch(/^launch-check:tocsin:[0-9a-f]{12}$/);
    const line = String(p.body.line);
    expect(line).toContain("tocsin launch-check FAIL (https://github.com/Fortunian/tocsin/actions/runs/1)");
    expect(line).toContain("FAIL cov-count: under the threshold (90%, or all under 50 OSV ids): npm 7536 of 11160 (backfill 7536)");
    expect(line).toContain("FAIL cov-lodash: POST /v1/check: HTTP 500");
    expect(line).not.toContain("WARN");
    expect(state()).not.toBeNull();
    expect(state()).not.toBe("");
  });

  it("2. the same output on the next run: 0 POSTs, alert skipped", async () => {
    await alert(RED);
    posts = [];
    const r = await alert(RED);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("alert: skipped (same FAIL lines as the previous run)");
    expect(posts).toHaveLength(0);
  });

  it("3. the same FAIL lines with other numbers (11160 -> 11170): 0 POSTs", async () => {
    await alert(RED);
    posts = [];
    const r = await alert(RED.replaceAll("11160", "11170").replaceAll("7536", "7540"));
    expect(r.out).toContain("alert: skipped");
    expect(posts).toHaveLength(0);
  });

  it("4. one more FAIL line (a new check): 1 POST", async () => {
    await alert(RED);
    posts = [];
    const r = await alert(RED + "\nFAIL status: not ok (max age 24 h): osv (last error: boom)");
    expect(r.out).toContain("alert: sent (3 FAIL lines)");
    expect(posts).toHaveLength(1);
  });

  it("4b. a new ecosystem inside the same FAIL check is a new state: 1 POST", async () => {
    await alert(RED);
    posts = [];
    const r = await alert(RED.replace("npm 7536 of 11160 (backfill 7536)", "npm 7536 of 11160 (backfill 7536); Alpine 4721 of 11961 (backfill 4721)"));
    expect(r.out).toContain("alert: sent (2 FAIL lines)");
    expect(posts).toHaveLength(1);
  });

  it("5. a green run clears the state with 0 POSTs; the old FAIL lines after it alert again", async () => {
    await alert(RED);
    posts = [];
    const g = await alert(GREEN);
    expect(g.code, g.out).toBe(0);
    expect(g.out).toContain("alert: none (no FAIL lines)");
    expect(posts).toHaveLength(0);
    expect(state() ?? "").toBe("");
    const r = await alert(RED);
    expect(r.out).toContain("alert: sent (2 FAIL lines)");
    expect(posts).toHaveLength(1);
  });

  it("6. the console answers 500: exit 1, an ::error:: line, the state is not changed", async () => {
    answer = 500;
    const r = await alert(RED);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^::error::alert: not sent: .*HTTP 500/m);
    expect(posts).toHaveLength(1);
    expect(state()).toBeNull();
    // The next run sends again: a failed send is never recorded as sent.
    answer = 200;
    const again = await alert(RED);
    expect(again.out).toContain("alert: sent (2 FAIL lines)");
  });

  it("7. HARNESS_ALERT_TOKEN unset: exit 1, 0 POSTs, the state is not changed", async () => {
    const r = await alert(RED, { HARNESS_ALERT_TOKEN: undefined });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^::error::alert: not sent: .*HARNESS_ALERT_TOKEN/m);
    expect(posts).toHaveLength(0);
    expect(state()).toBeNull();
  });

  it("7b. HARNESS_CONSOLE_URL unset: exit 1, 0 POSTs", async () => {
    const r = await alert(RED, { HARNESS_CONSOLE_URL: "" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^::error::alert: not sent: .*HARNESS_CONSOLE_URL/m);
    expect(posts).toHaveLength(0);
  });

  it("8. WARN, ok and cov-count info lines alone are not a failure state", async () => {
    const r = await alert(RED.split("\n").filter((l) => !l.startsWith("FAIL ")).join("\n"));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("alert: none (no FAIL lines)");
    expect(posts).toHaveLength(0);
  });

  it("10. ALERT_LINE_MAX is a knob: the joined FAIL lines are cut to it (default 1500)", async () => {
    const prefix = "tocsin launch-check FAIL (https://github.com/Fortunian/tocsin/actions/runs/1): ";
    const r = await alert(RED, { ALERT_LINE_MAX: "20" });
    expect(r.code, r.out).toBe(0);
    expect(String(posts[0].body.line)).toBe(prefix + "FAIL cov-count: unde");
    posts = [];
    const long = RED + "\nFAIL cov-x: " + "y".repeat(3000);
    const d = await alert(long);
    expect(d.code, d.out).toBe(0);
    expect(String(posts[0].body.line).length).toBe(prefix.length + 1500);
  });

  it("11. a bad ALERT_TIMEOUT_S or ALERT_LINE_MAX: exit 1, an ::error:: line, 0 POSTs", async () => {
    for (const env of [{ ALERT_TIMEOUT_S: "abc" }, { ALERT_LINE_MAX: "0" }]) {
      const r = await alert(RED, env);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/^::error::alert: not sent: ALERT_(TIMEOUT_S|LINE_MAX) must be/m);
    }
    expect(posts).toHaveLength(0);
    expect(state()).toBeNull();
  });
});

describe("launch-check.yml: the alert step (TCS-111)", () => {
  interface Step {
    id?: string;
    name?: string;
    uses?: string;
    run?: string;
    if?: string;
    shell?: string;
    with?: Record<string, string>;
    env?: Record<string, string>;
  }
  const wf = parse(readFileSync(join(ROOT, ".github", "workflows", "launch-check.yml"), "utf8")) as { jobs: Record<string, { steps: Step[]; permissions?: Record<string, string> }> };
  const steps = wf.jobs["launch-check"].steps;
  const at = (pred: (s: Step) => boolean) => steps.findIndex(pred);

  it("9. workflow: cache restore, check (tee), alert on every scheduled run, cache save, in that order", () => {
    const restore = at((s) => (s.uses ?? "").startsWith("actions/cache/restore@"));
    const check = at((s) => (s.run ?? "").includes("scripts/launch-check.sh |"));
    const alertAt = at((s) => (s.run ?? "").includes("scripts/launch-check-alert.sh"));
    const save = at((s) => (s.uses ?? "").startsWith("actions/cache/save@"));
    expect([restore, check, alertAt, save].every((i) => i >= 0), JSON.stringify(steps)).toBe(true);
    expect(restore).toBeLessThan(check);
    expect(check).toBeLessThan(alertAt);
    expect(alertAt).toBeLessThan(save);

    const a = steps[alertAt];
    expect(a.if).toContain("always()");
    expect(a.if).toContain("github.event_name == 'schedule'");
    expect(a.env?.HARNESS_CONSOLE_URL).toContain("vars.HARNESS_CONSOLE_URL");
    expect(a.env?.HARNESS_ALERT_TOKEN).toContain("secrets.HARNESS_ALERT_TOKEN");

    // The check tees to the file the alert step reads, and keeps its exit code (bash = pipefail).
    const teeFile = /\|\s*tee\s+(\S+)/.exec(steps[check].run ?? "")?.[1];
    expect(teeFile).toBeTruthy();
    expect(a.run).toContain(teeFile!);
    expect(steps[check].shell).toBe("bash");

    expect(steps[restore].with?.path).toBe(".launch-check-state");
    expect(steps[save].with?.path).toBe(".launch-check-state");
    expect(steps[restore].if).toContain("github.event_name == 'schedule'");
    expect(steps[save].if).toContain("always()");
    expect(a.run).toContain(".launch-check-state/fail-state.txt");
  });
});
