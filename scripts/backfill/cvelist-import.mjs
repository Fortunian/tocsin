#!/usr/bin/env node
// cvelist-import.mjs: the one-time product history backfill (TCS-129). It reads
// the CVE List v5 midnight bulk zip (CVEProject/cvelistV5 release asset; the
// outer zip holds cves.zip) and posts every CVE 5 record to
// <TOCSIN_URL>/v1/internal/import-product in batches. The server keeps only the
// CVEs that name a product_catalog row. A rerun resumes after the last batch
// the server recorded (backfill row ecosystem 'product').
// .github/workflows/backfill-product.yml runs it; docs/INFRASTRUCTURE.md says why.
//
// Env:
//   IMPORT_TOKEN    the worker secret IMPORT_TOKEN (required)
//   TOCSIN_URL      the Tocsin host                         default https://tocsin.sh
//   CVELIST_ZIP_URL the bulk zip                            default: the midnight release of --date
//   IMPORT_RETRIES  retries of a 5xx or network error       default 3
//   IMPORT_BACKOFF_MS  first retry wait, doubled each time  default 2000
// The server's settings row import.max_batch caps --batch.
//
//   IMPORT_TOKEN=... node scripts/backfill/cvelist-import.mjs [--date 2026-12-14] [--batch 100] [--zip ./all.zip]
//
// Exit 0 when the final batch is recorded (done_at set). Exit 1 otherwise.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { readZip } from "./osv-import.mjs";

const DEFAULTS = { tocsin: "https://tocsin.sh", batch: 100, retries: 3, backoffMs: 2000 };
const RELEASE = "https://github.com/CVEProject/cvelistV5/releases/download";

function fail(msg) {
  console.error(`backfill-product: ${msg}`);
  process.exit(1);
}

function posInt(name, raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) fail(`${name} must be a positive integer, got '${raw}'`);
  return Number(raw);
}

class HttpError extends Error {
  constructor(status, text) {
    super(`HTTP ${status}: ${text.slice(0, 300)}`);
    this.status = status;
  }
}

async function request(url, init, retries, backoffMs) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, init);
      if (res.ok) return res;
      const text = await res.text();
      if (res.status < 500 || attempt >= retries) throw new HttpError(res.status, text);
      console.error(`backfill-product: ${init.method ?? "GET"} ${url}: HTTP ${res.status}, retry ${attempt + 1} of ${retries}`);
    } catch (err) {
      if (err instanceof HttpError || attempt >= retries) throw err;
      console.error(`backfill-product: ${init.method ?? "GET"} ${url}: ${err.message}, retry ${attempt + 1} of ${retries}`);
    }
    await new Promise((r) => setTimeout(r, backoffMs * 2 ** attempt));
  }
}

const idOf = (name) => name.replace(/^.*\//, "").replace(/\.json$/, "");
// CVE-2021-23017 < CVE-2021-100000: order by year, then the number.
const keyOf = (id) => {
  const m = /^CVE-(\d{4})-(\d+)$/.exec(id);
  return m ? `${m[1]}-${m[2].padStart(12, "0")}` : id;
};

// The record files of the bulk zip, in CVE order. A release zip that holds
// cves.zip is opened one level down.
export async function cveEntries(bytes) {
  let z = await readZip(bytes);
  const inner = z.entries.find((e) => /(^|\/)cves\.zip$/.test(e.name));
  if (inner) z = await readZip(await z.read(inner));
  const files = z.entries.filter((e) => /(^|\/)CVE-\d{4}-\d+\.json$/.test(e.name)).sort((a, b) => (keyOf(idOf(a.name)) < keyOf(idOf(b.name)) ? -1 : 1));
  return { z, files };
}

// get(): the backfill row; post(body): one POST, throws on failure.
export async function runProductBackfill({ zip, post, get, batch = 100, log = () => {} }) {
  const { z, files } = await cveEntries(zip);
  const row = await get();
  const resume = row.last_id !== null && row.done_at === null ? keyOf(row.last_id) : null;
  const size = Math.max(1, Math.min(batch, row.max_batch ?? batch));
  const dec = new TextDecoder();
  const totals = { imported: 0, unchanged: 0, skipped: 0, errors: 0, posts: 0, done_at: null };
  let records = [];
  let skipped = 0;
  let lastId = row.last_id;
  let start = resume === null;
  const send = async (final) => {
    const a = await post({ records, skipped, last_id: lastId ?? "", final, ...(start ? { start: true } : {}) });
    totals.imported += a.imported;
    totals.unchanged += a.unchanged;
    totals.skipped += a.skipped;
    totals.errors += a.errors.length;
    totals.posts += 1;
    if (final) totals.done_at = a.done_at;
    log(`batch ${totals.posts}: ${records.length} records, ${a.imported} imported, ${a.unchanged} unchanged, ${a.skipped} skipped, ${a.errors.length} errors, last_id ${a.last_id}${final ? ", done" : ""}`);
    records = [];
    skipped = 0;
    start = false;
  };
  for (const entry of files) {
    const id = idOf(entry.name);
    if (resume !== null && keyOf(id) <= resume) continue;
    lastId = id;
    const rec = JSON.parse(dec.decode(await z.read(entry)));
    if (rec?.cveMetadata?.state !== "PUBLISHED") {
      skipped += 1;
      continue;
    }
    records.push(rec);
    if (records.length >= size) await send(false);
  }
  if (lastId === null) throw new Error("the zip has no CVE record");
  await send(true);
  return totals;
}

async function main() {
  const { values } = parseArgs({ options: { date: { type: "string" }, batch: { type: "string" }, zip: { type: "string" } } });
  const batch = posInt("--batch", values.batch, DEFAULTS.batch);
  const retries = posInt("IMPORT_RETRIES", process.env.IMPORT_RETRIES, DEFAULTS.retries);
  const backoffMs = posInt("IMPORT_BACKOFF_MS", process.env.IMPORT_BACKOFF_MS, DEFAULTS.backoffMs);
  const token = (process.env.IMPORT_TOKEN ?? "").trim();
  if (token === "") fail("IMPORT_TOKEN is not set");
  const tocsin = (process.env.TOCSIN_URL || DEFAULTS.tocsin).replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${token}` };

  let zip;
  if (values.zip) {
    zip = new Uint8Array(await readFile(values.zip));
  } else {
    const date = values.date || new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`--date must be YYYY-MM-DD, got '${date}'`);
    const url = process.env.CVELIST_ZIP_URL || `${RELEASE}/cve_${date}_at_midnight/${date}_all_CVEs_at_midnight.zip`;
    console.log(`backfill-product: download ${url}`);
    zip = new Uint8Array(await (await request(url, { method: "GET" }, retries, backoffMs)).arrayBuffer());
  }
  console.log(`backfill-product: ${zip.length} bytes`);
  const endpoint = `${tocsin}/v1/internal/import-product`;
  const totals = await runProductBackfill({
    zip,
    batch,
    log: (line) => console.log(`backfill-product: ${line}`),
    get: async () => (await request(endpoint, { method: "GET", headers: auth }, retries, backoffMs)).json(),
    post: async (body) => (await request(endpoint, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) }, retries, backoffMs)).json(),
  });
  if (!totals.done_at) fail("the final batch answered no done_at");
  console.log(`backfill-product: done at ${totals.done_at}: ${totals.imported} imported, ${totals.unchanged} unchanged, ${totals.skipped} skipped, ${totals.errors} errors in ${totals.posts} requests`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
