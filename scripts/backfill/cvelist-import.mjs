#!/usr/bin/env node
// cvelist-import.mjs: the product history backfill (TCS-129). It reads the CVE
// List v5 records from a directory (the unpacked "all_CVEs_at_midnight" zip of
// https://github.com/CVEProject/cvelistV5/releases; the workflow
// .github/workflows/backfill-product.yml downloads and unpacks it) and posts
// them to <TOCSIN_URL>/v1/internal/import-product in batches, in CVE id order.
// A rerun resumes after the last_id the server recorded (GET of the route).
// Only records that name a vendor, a product or a cpe are sent; the server
// writes the enabled catalog products only.
//
// Env:
//   IMPORT_TOKEN       the worker secret IMPORT_TOKEN (required)
//   TOCSIN_URL         the Tocsin host                        default https://tocsin.sh
//   IMPORT_RETRIES     retries of a 5xx or network error      default 3
//   IMPORT_BACKOFF_MS  first retry wait, doubled each time    default 2000
// The server's settings row import.max_batch caps --batch.
//
//   IMPORT_TOKEN=... node scripts/backfill/cvelist-import.mjs --dir ./cves [--batch 100]
//
// Exit 0 when the final batch is recorded. Exit 1 on a 4xx at once, on a 5xx
// or network error after the retries, on a batch the server answers with
// errors (TCS-144), or on bad input.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

function fail(msg) {
  console.error(`cvelist-import: ${msg}`);
  process.exit(1);
}
function posInt(name, raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) fail(`${name} must be a positive integer, got '${raw}'`);
  return Number(raw);
}

// CVE-2021-1234 < CVE-2021-12345: compare year, then number.
export function cveOrder(a, b) {
  const pa = /^CVE-(\d+)-(\d+)$/.exec(a);
  const pb = /^CVE-(\d+)-(\d+)$/.exec(b);
  if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0;
  return Number(pa[1]) - Number(pb[1]) || Number(pa[2]) - Number(pb[2]);
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (/^CVE-\d+-\d+\.json$/.test(e.name)) yield p;
  }
}

const named = (r) => (r?.containers?.cna?.affected ?? []).some((a) => (a.vendor && a.product) || (a.cpes ?? []).length > 0);

async function request(url, init, retries, backoffMs) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, init);
      if (res.ok) return res.json();
      const text = await res.text();
      if (res.status < 500 || attempt >= retries) throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`), { final: true });
    } catch (err) {
      if (err.final || attempt >= retries) throw err;
    }
    await new Promise((r) => setTimeout(r, backoffMs * 2 ** attempt));
  }
}

async function main() {
  const { values } = parseArgs({ options: { dir: { type: "string" }, batch: { type: "string" } } });
  if (!values.dir) fail("--dir is required");
  const token = (process.env.IMPORT_TOKEN ?? "").trim();
  if (!token) fail("IMPORT_TOKEN is not set");
  const base = (process.env.TOCSIN_URL || "https://tocsin.sh").replace(/\/$/, "");
  const retries = posInt("IMPORT_RETRIES", process.env.IMPORT_RETRIES, 3);
  const backoffMs = posInt("IMPORT_BACKOFF_MS", process.env.IMPORT_BACKOFF_MS, 2000);
  const url = `${base}/v1/internal/import-product`;
  const auth = { Authorization: `Bearer ${token}` };
  const state = await request(url, { headers: auth }, retries, backoffMs);
  const batch = Math.min(posInt("--batch", values.batch, 100), state.max_batch);
  const resumeAfter = state.done_at ? null : state.last_id;

  const files = [...walk(values.dir)].map((p) => ({ p, id: p.split("/").pop().replace(/\.json$/, "") }));
  files.sort((a, b) => cveOrder(a.id, b.id));
  const todo = resumeAfter ? files.filter((f) => cveOrder(f.id, resumeAfter) > 0) : files;
  console.log(`cvelist-import: ${files.length} records, ${todo.length} after ${resumeAfter ?? "the start"}, batch ${batch}`);

  let records = [];
  let skipped = 0;
  let total = { imported: 0, unchanged: 0, skipped: 0 };
  let first = resumeAfter === null;
  for (let i = 0; i < todo.length; i++) {
    const rec = JSON.parse(readFileSync(todo[i].p, "utf8"));
    if (named(rec)) records.push(rec);
    else skipped += 1;
    const last = i === todo.length - 1;
    if (records.length >= batch || last) {
      const body = { records, skipped, last_id: todo[i].id, final: last, start: first };
      const a = await request(url, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) }, retries, backoffMs);
      for (const k of Object.keys(total)) total[k] += a[k];
      // A batch with errors stops the run before its final batch, so no
      // product history is marked complete after a failed batch (TCS-144).
      if (a.errors?.length) fail(`${todo[i].id}: ${a.errors.length} error(s): ${a.errors.slice(0, 5).join("; ")}`);
      records = [];
      skipped = 0;
      first = false;
    }
  }
  console.log(`cvelist-import: done imported=${total.imported} unchanged=${total.unchanged} skipped=${total.skipped}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((err) => fail(err.message));
