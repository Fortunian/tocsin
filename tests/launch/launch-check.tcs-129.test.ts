import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LocalWorker, startLocalWorker } from "./local-worker.tcs-14";

// TCS-129: the PRODUCT_CHECK=1 checks of scripts/launch-check.sh against the
// real worker in Miniflare. The nginx advisory is written through the
// production import route (POST /v1/internal/import-product) from the real CVE
// List v5 record of CVE-2021-23017 (its versions are text only, so it is stored
// as "check the advisory"). The nvd-cpe source then adds the NVD CPE range in
// one production cron tick; NVD is a local fake serving the NVD 2.0 fixture.
// Only the product check lines are asserted,
// so the CLI is `true` (cli-connect FAILs).
const ROOT = join(import.meta.dirname, "..", "..");
const TOKEN = "tok-launch-129";
const HOUR = 3_600_000;
const nginx = readFileSync(join(ROOT, "tests/fixtures/cvelist/CVE-2021-23017.json"), "utf8");
const nvdPage = readFileSync(join(ROOT, "tests/fixtures/nvd-cpe/cve-2021-23017.json"), "utf8");
const NVD = "https://services.nvd.nist.gov/rest/json/cves/2.0";

function run(env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn("bash", ["scripts/launch-check.sh"], { cwd: ROOT, env: { ...process.env, BASE_URL: w.url, TOCSIN_CLI: "true", PRODUCT_CHECK: "1", ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out }));
  });
}
const lines = (out: string, check: string) => out.split("\n").filter((l) => l.includes(check));

let w: LocalWorker;
beforeEach(async () => {
  w = await startLocalWorker({
    text: { IMPORT_TOKEN: TOKEN },
    outbound: (url) => (url.startsWith(NVD) ? Promise.resolve(new Response(nvdPage, { status: 200 })) : undefined),
  });
  // One catalog product only, so coverage is a one-product question.
  await w.db.prepare("UPDATE product_catalog SET enabled = 0 WHERE id <> 'f5:nginx'").run();
  const fresh = new Date(Date.now() - HOUR).toISOString();
  await w.db.prepare("UPDATE sources SET last_ok_at = ? WHERE id IN ('cvelist', 'nvd-cpe') OR id LIKE 'vendor-%'").bind(fresh).run();
  await w.db.prepare("UPDATE sources SET enabled = 1 WHERE id IN ('cvelist', 'nvd-cpe')").run();
});
afterEach(async () => {
  await w.dispose();
});

async function importNginx(): Promise<void> {
  const res = await fetch(`${w.url}/v1/internal/import-product`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ records: [JSON.parse(nginx)], skipped: 0, last_id: "CVE-2021-23017", start: true }),
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { imported: number }).imported).toBe(1);
  // One cron tick with only nvd-cpe enabled: the window ends now.
  await w.db.prepare("UPDATE sources SET enabled = CASE WHEN id = 'nvd-cpe' THEN 1 ELSE 0 END").run();
  await w.db.prepare("UPDATE sources SET config_json = json_set(config_json, '$.cursor', ?), last_ok_at = NULL WHERE id = 'nvd-cpe'").bind(new Date(Date.now() - 2 * HOUR).toISOString()).run();
  await (await w.mf.getWorker()).scheduled({ cron: "*/10 * * * *", scheduledTime: new Date() });
  const deadline = Date.now() + 15_000;
  while (!(await w.db.prepare("SELECT last_ok_at FROM sources WHERE id = 'nvd-cpe'").first<{ last_ok_at: string | null }>())?.last_ok_at) {
    if (Date.now() > deadline) throw new Error(`nvd-cpe tick did not finish: ${JSON.stringify(await w.db.prepare("SELECT last_error FROM sources WHERE id = 'nvd-cpe'").first())}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  await w.db.prepare("UPDATE sources SET enabled = 1 WHERE id IN ('cvelist', 'node-runtime', 'php-runtime') OR id LIKE 'vendor-%'").run();
}

describe("launch-check.sh product checks (TCS-129)", () => {
  it("cov-product FAILs and names the enabled product with no advisory; stack-smoke FAILs", async () => {
    const r = await run({});
    expect(lines(r.out, "cov-product"), r.out).toEqual(["FAIL cov-product: 0 of 1 enabled products have coverage; uncovered: f5:nginx"]);
    expect(lines(r.out, "stack-smoke")[0]).toMatch(/^FAIL stack-smoke: /);
    expect(r.code).toBe(1);
  });

  it("after the import, cov-product and stack-smoke pass", async () => {
    await importNginx();
    const r = await run({});
    expect(lines(r.out, "cov-product"), r.out).toEqual(["ok cov-product"]);
    expect(lines(r.out, "stack-smoke"), r.out).toEqual(["ok stack-smoke"]);
    expect(r.out).toMatch(/launch-check: \d+ of 8 passed/);
  });

  it("vendor-age: a vendor source last ok 49 hours ago FAILs, 47 hours passes", async () => {
    await w.db.prepare("UPDATE sources SET last_ok_at = ? WHERE id = 'cvelist'").bind(new Date(Date.now() - 49 * HOUR).toISOString()).run();
    const late = await run({});
    expect(lines(late.out, "vendor-age"), late.out).toEqual([expect.stringMatching(/^FAIL vendor-age: older than 48 h: cvelist \(last ok /)]);
    await w.db.prepare("UPDATE sources SET last_ok_at = ? WHERE id = 'cvelist'").bind(new Date(Date.now() - 47 * HOUR).toISOString()).run();
    const fresh = await run({});
    expect(lines(fresh.out, "vendor-age"), fresh.out).toEqual(["ok vendor-age"]);
  });

  it("VENDOR_MAX_AGE_HOURS sets the limit; without PRODUCT_CHECK there is no product line", async () => {
    await w.db.prepare("UPDATE sources SET last_ok_at = ? WHERE id = 'cvelist'").bind(new Date(Date.now() - 3 * HOUR).toISOString()).run();
    expect(lines((await run({ VENDOR_MAX_AGE_HOURS: "2" })).out, "vendor-age")[0]).toMatch(/^FAIL vendor-age: older than 2 h: cvelist/);
    const off = await run({ PRODUCT_CHECK: "" });
    expect(off.out).not.toMatch(/cov-product|stack-smoke|vendor-age/);
    expect(off.out).toMatch(/launch-check: \d+ of 5 passed/);
  });
});
