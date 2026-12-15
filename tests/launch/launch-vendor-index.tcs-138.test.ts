import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LocalWorker, startLocalWorker } from "./local-worker.tcs-14";

// TCS-138 (C1): the vendor-index check of scripts/launch-check.sh under
// PRODUCT_CHECK=1, against the real worker in Miniflare. It reads /v1/status
// sources[] with an id that starts with "vendor-" and FAILs a source whose
// last good index read (last_index_at) is null or older than
// VENDOR_MAX_AGE_HOURS (default 48). cvelist and nvd-cpe have no index read
// and are never judged by this check. Only the vendor-index line is asserted.
const ROOT = join(import.meta.dirname, "..", "..");
const HOUR = 3_600_000;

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
const ago = (h: number) => new Date(Date.now() - h * HOUR).toISOString();

let w: LocalWorker;
beforeEach(async () => {
  w = await startLocalWorker();
  // Every vendor source read its index 1 hour ago; cvelist and nvd-cpe are enabled with no index read.
  await w.db.prepare("UPDATE sources SET enabled = 1, last_index_at = ?, last_index_entries = 30 WHERE id LIKE 'vendor-%'").bind(ago(1)).run();
  await w.db.prepare("UPDATE sources SET enabled = 1, last_index_at = NULL, last_index_entries = NULL WHERE id IN ('cvelist', 'nvd-cpe')").run();
});
afterEach(async () => {
  await w.dispose();
});

describe("launch-check.sh vendor-index (TCS-138)", () => {
  it("FAILs naming vendor-cisco when it has no index read yet", async () => {
    await w.db.prepare("UPDATE sources SET last_index_at = NULL, last_index_entries = NULL WHERE id = 'vendor-cisco'").run();
    const r = await run({ PRODUCT_CHECK: "1" });
    const lines = pick(r.out, "vendor-index");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^FAIL vendor-index: /);
    expect(lines[0]).toContain("vendor-cisco");
    expect(lines[0]).toContain("no index read yet");
    expect(lines[0]).not.toContain("vendor-fortinet");
    expect(lines[0]).not.toContain("cvelist");
    expect(lines[0]).not.toContain("nvd-cpe");
    expect(r.code).toBe(1);
  });

  it("FAILs naming vendor-cisco with its last_index_at and entry count when the read is 49 hours old", async () => {
    const t = ago(49);
    await w.db.prepare("UPDATE sources SET last_index_at = ?, last_index_entries = 2901 WHERE id = 'vendor-cisco'").bind(t).run();
    const r = await run({ PRODUCT_CHECK: "1" });
    const lines = pick(r.out, "vendor-index");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^FAIL vendor-index: /);
    expect(lines[0]).toContain("vendor-cisco");
    expect(lines[0]).toContain(t);
    expect(lines[0]).toContain("2901");
    expect(lines[0]).not.toContain("vendor-paloalto");
  });

  it("is ok when every vendor source read its index 1 hour ago (cvelist with no index read is not judged)", async () => {
    const r = await run({ PRODUCT_CHECK: "1" });
    expect(pick(r.out, "vendor-index")).toEqual(["ok vendor-index"]);
  });

  it("does not run without PRODUCT_CHECK=1", async () => {
    await w.db.prepare("UPDATE sources SET last_index_at = NULL WHERE id = 'vendor-cisco'").run();
    const r = await run({});
    expect(pick(r.out, "vendor-index")).toEqual([]);
  });
});
