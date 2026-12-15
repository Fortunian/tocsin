#!/usr/bin/env node
// cna-alias-coverage.mjs (TCS-144): per enabled catalog product, how many CVE
// List records resolve to it, and how many CNA aliases ("vendor|product") it
// has. A product with 0 records prints first, so a missing alias is visible.
//
// Input: a directory of CVE 5 records (the unpacked cvelistV5 zip) and the
// alias rows as JSON, exported from D1 with:
//   npx wrangler d1 execute tocsin --remote --json --command \
//     "SELECT a.alias, a.product_id FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id WHERE c.enabled = 1" > aliases.json
//
//   node scripts/report/cna-alias-coverage.mjs --dir ./cves --aliases aliases.json
//
// Output: one line per product, "<product> <records resolved> <cna aliases>".
// The keys are the ones keysOf builds in src/ingest/cvelist.ts. Exit 1 on bad input.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const norm = (s) => s.trim().toLowerCase();

export function keysOf(a) {
  const keys = [];
  if (typeof a?.vendor === "string" && typeof a.product === "string") keys.push(`${norm(a.vendor)}|${norm(a.product)}`);
  for (const cpe of Array.isArray(a?.cpes) ? a.cpes : []) {
    const p = typeof cpe === "string" ? cpe.split(":") : [];
    if (p.length > 4 && p[0] === "cpe" && p[1] === "2.3") keys.push(norm(`${p[3]}:${p[4]}`));
  }
  return keys;
}

// The rows of a wrangler --json answer ([{results:[...]}]) or a plain array.
export function aliasRows(json) {
  const rows = Array.isArray(json) && json[0]?.results ? json.flatMap((r) => r.results) : json;
  if (!Array.isArray(rows)) throw new Error("aliases: expected an array of {alias, product_id}");
  return rows.filter((r) => typeof r?.alias === "string" && typeof r.product_id === "string");
}

/** The report lines for records (CVE 5 objects) and alias rows. */
export function coverage(records, rows) {
  const byAlias = new Map(rows.map((r) => [r.alias, r.product_id]));
  const stats = new Map();
  for (const r of rows) {
    const s = stats.get(r.product_id) ?? { records: 0, cna: 0 };
    if (r.alias.includes("|")) s.cna += 1;
    stats.set(r.product_id, s);
  }
  for (const rec of records) {
    const affected = rec?.containers?.cna?.affected;
    const hit = new Set();
    for (const a of Array.isArray(affected) ? affected : []) {
      const id = keysOf(a).map((k) => byAlias.get(k)).find((x) => x !== undefined);
      if (id) hit.add(id);
    }
    for (const id of hit) stats.get(id).records += 1;
  }
  return [...stats.entries()]
    .sort(([a, x], [b, y]) => x.records - y.records || (a < b ? -1 : 1))
    .map(([id, s]) => `${id} ${s.records} ${s.cna}`);
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (/^CVE-\d+-\d+\.json$/.test(e.name)) yield p;
  }
}

function main() {
  const { values } = parseArgs({ options: { dir: { type: "string" }, aliases: { type: "string" } } });
  if (!values.dir || !values.aliases) throw new Error("--dir and --aliases are required");
  const rows = aliasRows(JSON.parse(readFileSync(values.aliases, "utf8")));
  const records = [...walk(values.dir)].map((p) => JSON.parse(readFileSync(p, "utf8")));
  for (const line of coverage(records, rows)) console.log(line);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (err) {
    console.error(`cna-alias-coverage: ${err.message}`);
    process.exit(1);
  }
}
