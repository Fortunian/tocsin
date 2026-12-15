#!/usr/bin/env node
// csaf-import.mjs: the CSAF vendor import job (TCS-138). Workers egress gets
// HTTP 403 from cisco.com, so this script reads the vendor feed outside
// Workers (the workflow .github/workflows/import-cisco.yml runs it in GitHub
// Actions) and posts it to <TOCSIN_URL>/v1/internal/import-csaf/<source>:
//   1. GET  /<source>            the server state (the source must be in import mode)
//   2. fetch the vendor index, POST it raw to /<source>/index
//   3. per round: GET /<source> for the due rows, fetch each document URL the
//      server lists, POST them to /<source>/documents. Stop when due is empty
//      or after --max-rounds rounds.
// The script fetches only the index URL and the URLs the server lists in due.
// Vendor requests send only `accept` and an honest `user-agent`
// (tocsin-import), never a browser user agent.
// A document answer of 4xx, or a 5xx or network error after the retries, is
// posted as { doc_id, error }; the server applies the cron's retry rule.
// If the server answers 413 (body over its settings row import.max_body_bytes),
// the script splits the request in two; one document over the limit is posted
// as an error item.
//
// Env:
//   IMPORT_TOKEN       the worker secret IMPORT_TOKEN (required)
//   TOCSIN_URL         the Tocsin host                        default https://tocsin.sh
//   IMPORT_RETRIES     retries of a 5xx or network error      default 3
//   IMPORT_BACKOFF_MS  first retry wait, doubled each time    default 2000
// The server's config_json.max_docs_per_tick caps the documents per round.
//
//   IMPORT_TOKEN=... node scripts/backfill/csaf-import.mjs --source vendor-cisco \
//     --index-url https://www.cisco.com/.well-known/csaf/changes.csv [--max-rounds 50]
//
// Exit 0 when the rounds end. Exit 1 when the index fetch fails, the index
// reads 0 entries (server 422), on a 4xx from the server, on a 5xx or network
// error from the server after the retries, or on bad input.

export const USER_AGENT = "tocsin-import (+https://github.com/Fortunian/tocsin)";
export const DEFAULTS = { retries: 3, backoffMs: 2000, maxRounds: 50 };

const VENDOR_HEADERS = { accept: "application/json, text/csv, text/plain;q=0.9, */*;q=0.1", "user-agent": USER_AGENT };

class HttpError extends Error {
  constructor(status, msg) {
    super(msg);
    this.status = status;
  }
}

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

// One request with retries on a 5xx or a network error. A 4xx is final.
async function withRetries(doFetch, url, init, retries, backoffMs) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await doFetch(url, init);
    } catch (err) {
      if (attempt >= retries) throw new Error(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      await sleep(backoffMs * 2 ** attempt);
      continue;
    }
    if (res.ok) return res;
    const text = await res.text();
    if (res.status < 500 || attempt >= retries) throw new HttpError(res.status, `${url}: HTTP ${res.status}: ${text.slice(0, 300)}`);
    await sleep(backoffMs * 2 ** attempt);
  }
}

/**
 * The script core. `fetchApi` calls Tocsin, `fetchVendor` calls the vendor
 * (both have the signature of fetch). Throws when the run must end red.
 * Returns { source, index_entries, new_entries, rounds, ok, empty, failed,
 * unknown, upserted, unchanged, deferred, fetch_errors }.
 */
export async function runCsafImport({ base, token, source, indexUrl, fetchApi, fetchVendor, maxRounds = DEFAULTS.maxRounds, retries = DEFAULTS.retries, backoffMs = DEFAULTS.backoffMs, log = () => {} }) {
  if (!source || !/^[a-z0-9-]+$/.test(source)) throw new Error(`bad source '${source}'`);
  if (!indexUrl) throw new Error("indexUrl is required");
  const url = `${String(base).replace(/\/$/, "")}/v1/internal/import-csaf/${source}`;
  const auth = { Authorization: `Bearer ${token}` };
  const json = { ...auth, "Content-Type": "application/json" };
  const api = async (path, init) => (await withRetries(fetchApi, `${url}${path}`, init, retries, backoffMs)).json();

  // 1. The server state: 404 or 409 here ends the run before any vendor call.
  const state = await api("", { headers: auth });
  log(`${source}: cursor ${state.cursor ?? "none"}, last index read ${state.last_index_at ?? "never"}, max_docs ${state.max_docs}`);

  // 2. The index. A failed fetch writes nothing on the server.
  let indexText;
  try {
    indexText = await (await withRetries(fetchVendor, indexUrl, { headers: VENDOR_HEADERS }, retries, backoffMs)).text();
  } catch (err) {
    throw new Error(`index fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const idx = await api("/index", { method: "POST", headers: json, body: JSON.stringify({ index: indexText }) });
  log(`${source}: index_entries=${idx.index_entries} new_entries=${idx.new_entries} cursor=${idx.cursor}`);

  // 3. The due documents, round by round.
  const total = { ok: 0, empty: 0, failed: 0, unknown: 0, upserted: 0, unchanged: 0, deferred: 0, fetch_errors: 0 };
  const post = async (items) => {
    try {
      return [await api("/documents", { method: "POST", headers: json, body: JSON.stringify({ documents: items }) })];
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 413) throw err;
      if (items.length === 1) {
        const it = { doc_id: items[0].doc_id, error: "document over the import body limit (import.max_body_bytes)" };
        return [await api("/documents", { method: "POST", headers: json, body: JSON.stringify({ documents: [it] }) })];
      }
      const half = Math.ceil(items.length / 2);
      return [...(await post(items.slice(0, half))), ...(await post(items.slice(half)))];
    }
  };
  let rounds = 0;
  while (rounds < maxRounds) {
    const { due } = await api("", { headers: auth });
    if (!Array.isArray(due) || due.length === 0) break;
    rounds += 1;
    const items = [];
    for (const { doc_id, url: docUrl } of due) {
      try {
        const text = await (await withRetries(fetchVendor, docUrl, { headers: VENDOR_HEADERS }, retries, backoffMs)).text();
        let document;
        try {
          document = JSON.parse(text);
        } catch {
          items.push({ doc_id, error: `${docUrl}: body is not JSON` });
          total.fetch_errors += 1;
          continue;
        }
        items.push({ doc_id, document });
      } catch (err) {
        items.push({ doc_id, error: err instanceof Error ? err.message : String(err) });
        total.fetch_errors += 1;
      }
    }
    for (const a of await post(items)) {
      for (const k of ["ok", "empty", "failed", "unknown", "upserted", "unchanged", "deferred"]) total[k] += a[k] ?? 0;
      for (const w of (a.warnings ?? []).slice(0, 5)) log(`${source}: warning: ${w}`);
    }
    log(`${source}: round ${rounds}: ${due.length} due`);
  }
  return { source, index_entries: idx.index_entries, new_entries: idx.new_entries, rounds, ...total };
}

function posInt(name, raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`${name} must be a positive integer, got '${raw}'`);
  return Number(raw);
}

async function main() {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({ options: { source: { type: "string" }, "index-url": { type: "string" }, "max-rounds": { type: "string" } } });
  if (!values.source) throw new Error("--source is required");
  if (!values["index-url"]) throw new Error("--index-url is required");
  const token = (process.env.IMPORT_TOKEN ?? "").trim();
  if (!token) throw new Error("IMPORT_TOKEN is not set");
  const out = await runCsafImport({
    base: process.env.TOCSIN_URL || "https://tocsin.sh",
    token,
    source: values.source,
    indexUrl: values["index-url"],
    fetchApi: (u, i) => fetch(u, i),
    fetchVendor: (u, i) => fetch(u, i),
    maxRounds: posInt("--max-rounds", values["max-rounds"], DEFAULTS.maxRounds),
    retries: posInt("IMPORT_RETRIES", process.env.IMPORT_RETRIES, DEFAULTS.retries),
    backoffMs: posInt("IMPORT_BACKOFF_MS", process.env.IMPORT_BACKOFF_MS, DEFAULTS.backoffMs),
    log: (m) => console.log(`csaf-import: ${m}`),
  });
  console.log(
    `csaf-import: done source=${out.source} index_entries=${out.index_entries} new_entries=${out.new_entries} rounds=${out.rounds} ok=${out.ok} empty=${out.empty} failed=${out.failed} unknown=${out.unknown} upserted=${out.upserted} unchanged=${out.unchanged} deferred=${out.deferred}`,
  );
}

if (typeof process !== "undefined" && process.argv?.[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`csaf-import: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
