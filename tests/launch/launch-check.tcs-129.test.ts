import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LocalWorker, startLocalWorker } from "./local-worker.tcs-14";

// TCS-129: the product gates of scripts/launch-check.sh against the real worker
// in Miniflare, all three under PRODUCT_CHECK=1. cov-product reads /v1/status products;
// stack-smoke posts nginx 1.20.0 to /v1/check; vendor-age fails a vendor
// source (cvelist, nvd-cpe, vendor-*) older than VENDOR_MAX_AGE_HOURS.
// Only the lines of those checks are asserted (the CLI is `true`).
const ROOT = join(import.meta.dirname, "..", "..");
const TOKEN = "tok-launch-129";
const HOUR = 3_600_000;
const nginx = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/cvelist/CVE-2021-23017.json"), "utf8"));

function run(env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn("bash", ["scripts/launch-check.sh"], { cwd: ROOT, env: { ...process.env, BASE_URL: w.url, TOCSIN_CLI: "true", ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out }));
  });
}
const pick = (out: string, name: string) => out.split("\n").filter((l) => l.includes(` ${name}`));

let w: LocalWorker;
beforeEach(async () => {
  w = await startLocalWorker({ text: { IMPORT_TOKEN: TOKEN } });
  // Two enabled products only, so the coverage set is known.
  await w.db.prepare("UPDATE product_catalog SET enabled = 0 WHERE id NOT IN ('f5:nginx', 'redis:redis')").run();
});
afterEach(async () => {
  await w.dispose();
});

async function importNginx(): Promise<void> {
  const res = await fetch(`${w.url}/v1/internal/import-product`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ records: [nginx], last_id: "CVE-2021-23017", skipped: 0 }),
  });
  expect(res.status).toBe(200);
}
// One product advisory row, in the shape upsertAdvisory stores.
async function seedProduct(id: string, cve: string, component: string, affected: unknown[], cursor: number): Promise<void> {
  const doc = { id, cve_ids: [cve], ecosystem: "product", component, affected, fixed_versions: [], severity: { label: "high" }, exploited: false, published_at: "2021-06-01T00:00:00Z", modified_at: "2021-06-01T00:00:00Z", summary: "s", action: "a", references: [], sources: [{ source: "nvd-cpe", source_id: `${cve}|${component}`, url: "https://nvd.nist.gov/" }] };
  await w.db.batch([
    w.db.prepare("INSERT INTO advisories (id, cve_primary, ecosystem, component, severity_label, published_at, modified_at, doc_json, cursor) VALUES (?, ?, 'product', ?, 'high', '2021-06-01T00:00:00Z', '2021-06-01T00:00:00Z', ?, ?)").bind(id, cve, component, JSON.stringify(doc), cursor),
    w.db.prepare("INSERT INTO advisory_cves (cve, advisory_id) VALUES (?, ?)").bind(cve, id),
  ]);
}
const seedRedis = () => seedProduct("01TCS129REDIS", "CVE-2026-1291001", "redis:redis", [{ introduced: "0", fixed: "7.2.6" }], 9129001);
// The ranges the nvd-cpe source adds to CVE-2021-23017 (tests/fixtures/nvd-cpe/cve-2021-23017.json).
const seedNginxRanges = () => seedProduct("01TCS129NGINX", "CVE-2021-23017", "f5:nginx", [{ introduced: "0.6.18", fixed: "1.20.1" }], 9129002);

describe("launch-check.sh product gates (TCS-129)", () => {
  it("cov-product FAILs naming the enabled product with no advisory", async () => {
    await importNginx();
    const r = await run({ PRODUCT_CHECK: "1" });
    expect(pick(r.out, "cov-product")).toEqual(["FAIL cov-product: 1 of 2 enabled products have no advisory: redis:redis"]);
    expect(r.code).toBe(1);
  });

  it("cov-product passes when every enabled product has an advisory", async () => {
    await importNginx();
    await seedRedis();
    const r = await run({ PRODUCT_CHECK: "1" });
    expect(pick(r.out, "cov-product")).toEqual(["ok cov-product"]);
  });

  it("stack-smoke: nginx 1.20.0 lists CVE-2021-23017, and FAILs without it", async () => {
    let r = await run({ PRODUCT_CHECK: "1" });
    expect(pick(r.out, "stack-smoke")[0]).toMatch(/^FAIL stack-smoke: nginx 1\.20\.0 has no affected item for CVE-2021-23017/);
    await seedNginxRanges();
    r = await run({ PRODUCT_CHECK: "1" });
    expect(pick(r.out, "stack-smoke")).toEqual(["ok stack-smoke"]);
  });

  it("vendor-age: a vendor source last ok 49 hours ago FAILs, 47 hours ago passes", async () => {
    await w.db.prepare("UPDATE sources SET enabled = 1, last_error = NULL, last_ok_at = ? WHERE id = 'nvd-cpe'").bind(new Date(Date.now() - 49 * HOUR).toISOString()).run();
    let r = await run({ PRODUCT_CHECK: "1", MAX_AGE_HOURS: "100" });
    expect(pick(r.out, "vendor-age")[0]).toMatch(/^FAIL vendor-age: older than 48 h: nvd-cpe \(last ok /);
    await w.db.prepare("UPDATE sources SET last_ok_at = ? WHERE id = 'nvd-cpe'").bind(new Date(Date.now() - 47 * HOUR).toISOString()).run();
    r = await run({ PRODUCT_CHECK: "1", MAX_AGE_HOURS: "100" });
    expect(pick(r.out, "vendor-age")).toEqual(["ok vendor-age"]);
  });
});
