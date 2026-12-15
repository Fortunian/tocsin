// The CSAF vendor import path (TCS-138). Workers egress gets HTTP 403 from
// cisco.com, so scripts/backfill/csaf-import.mjs reads the vendor feed in
// GitHub Actions and posts it here: the raw index text, then the due
// documents. This route never fetches a URL. It runs the cron's own ledger
// code (src/ingest/csaf.ts recordIndex, dueDocuments, ingestCsafDocument), so
// every advisory write goes through upsertAdvisory with source = <id> and is
// idempotent on (source, source_id).
// Only a source whose sources.config_json.fetch is "import" (vendor-cisco since
// migration 0049) takes writes here; a Workers-fed source answers 409.
//   GET  /:source            the cursor, the last index read and the due rows
//   POST /:source/index      { index: "<raw index text>" }
//   POST /:source/documents  { documents: [{ doc_id, document } | { doc_id, error }] }
import { Hono, type Context, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Env } from "../env";
import {
  CsafIndexEmptyError,
  csafKnobs,
  dueDocuments,
  ingestCsafDocument,
  ledgerStatements,
  recordIndex,
  type CsafDocOptions,
  type CsafVendor,
  type DueRow,
} from "../ingest/csaf";
import { withD1Retry } from "../ingest/d1-retry";
import type { RunResult } from "../ingest/types";
import { CISCO } from "../ingest/vendor-cisco";
import { FORTINET } from "../ingest/vendor-fortinet";
import { PALOALTO } from "../ingest/vendor-paloalto";
import { jsonUtf8 } from "../lib/http";
import { getSettingInt } from "../lib/settings";
import { auth, FALLBACK_MAX_BODY_BYTES } from "./internal-import";

const NO_STORE = { "Cache-Control": "no-store" };

// The CSAF vendors this route can feed. The ledger table name comes from this
// code map only, never from the request.
const VENDORS = new Map<string, CsafVendor>([CISCO, FORTINET, PALOALTO].map((v) => [v.source, v]));

// PRIMARY KEY (id) on sources.
const SOURCE_SQL = "SELECT config_json, last_index_at, last_index_entries FROM sources WHERE id = ?";

type Ctx = Context<{ Bindings: Env }>;
interface Source {
  vendor: CsafVendor;
  cfg: Record<string, unknown>;
  last_index_at: string | null;
  last_index_entries: number | null;
}

// 404 for a source that is not a CSAF vendor, 409 for one the cron still
// fetches from Workers. Else the vendor and its config.
async function loadSource(c: Ctx): Promise<Source | Response> {
  const id = c.req.param("source") ?? "";
  const vendor = VENDORS.get(id);
  if (!vendor) return jsonUtf8(c, { error: `${id} is not a CSAF vendor source` }, 404, NO_STORE);
  const row = await c.env.DB.prepare(SOURCE_SQL)
    .bind(id)
    .first<{ config_json: string; last_index_at: string | null; last_index_entries: number | null }>();
  if (!row) return jsonUtf8(c, { error: `${id} has no sources row` }, 404, NO_STORE);
  let cfg: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(row.config_json);
    cfg = v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    cfg = {};
  }
  if (cfg.fetch !== "import") return jsonUtf8(c, { error: `${id} is not in import mode (config_json.fetch)` }, 409, NO_STORE);
  return { vendor, cfg, last_index_at: row.last_index_at, last_index_entries: row.last_index_entries };
}

async function limit(c: Ctx, next: Next) {
  const maxSize = await getSettingInt(c.env.DB, "import.max_body_bytes", FALLBACK_MAX_BODY_BYTES);
  return bodyLimit({ maxSize, onError: (c) => jsonUtf8(c, { error: `body over ${maxSize} bytes` }, 413, NO_STORE) })(c, next);
}

async function readJson(c: Ctx): Promise<Record<string, unknown> | null> {
  try {
    const v: unknown = JSON.parse(await c.req.text());
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const route = new Hono<{ Bindings: Env }>();
route.use("*", auth);

route.get("/:source", async (c) => {
  const s = await loadSource(c);
  if (s instanceof Response) return s;
  const id = s.vendor.source;
  const { maxDocs, retry } = csafKnobs(s.cfg, id);
  const due = await dueDocuments(c.env.DB, s.vendor.table, maxDocs, new Date().toISOString(), retry);
  return jsonUtf8(
    c,
    {
      source: id,
      cursor: typeof s.cfg.cursor === "string" ? s.cfg.cursor : null,
      last_index_at: s.last_index_at,
      last_index_entries: s.last_index_entries,
      max_docs: maxDocs,
      due: due.map((r) => ({ doc_id: r.doc_id, url: r.url })),
    },
    200,
    NO_STORE,
  );
});

route.post("/:source/index", limit, async (c) => {
  const s = await loadSource(c);
  if (s instanceof Response) return s;
  const b = await readJson(c);
  if (!b || typeof b.index !== "string") return jsonUtf8(c, { error: "index must be the raw index text" }, 400, NO_STORE);
  const id = s.vendor.source;
  const { retry } = csafKnobs(s.cfg, id);
  try {
    const out = await recordIndex(s.vendor, c.env.DB, s.cfg, id, b.index, new Date().toISOString(), retry, "the import POST");
    return jsonUtf8(c, { source: id, ...out }, 200, NO_STORE);
  } catch (err) {
    if (err instanceof CsafIndexEmptyError) return jsonUtf8(c, { error: err.message }, 422, NO_STORE);
    throw err;
  }
});

type Item = { doc_id: string; document: unknown } | { doc_id: string; error: string };

function itemOf(v: unknown): Item | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.doc_id !== "string" || o.doc_id === "") return null;
  const hasDoc = "document" in o;
  const hasErr = typeof o.error === "string" && o.error !== "";
  if (hasDoc === hasErr) return null;
  return hasErr ? { doc_id: o.doc_id, error: o.error as string } : { doc_id: o.doc_id, document: o.document };
}

route.post("/:source/documents", limit, async (c) => {
  const s = await loadSource(c);
  if (s instanceof Response) return s;
  const b = await readJson(c);
  if (!b || !Array.isArray(b.documents)) return jsonUtf8(c, { error: "documents must be an array" }, 400, NO_STORE);
  const id = s.vendor.source;
  const { maxDocs, cap, retryAfter, maxAttempts, retry } = csafKnobs(s.cfg, id);
  if (b.documents.length > maxDocs) {
    return jsonUtf8(c, { error: `more than ${maxDocs} documents in one request (config_json.max_docs_per_tick)` }, 413, NO_STORE);
  }
  const items: Item[] = [];
  for (const raw of b.documents) {
    const it = itemOf(raw);
    if (!it) return jsonUtf8(c, { error: "each item is { doc_id, document } or { doc_id, error }" }, 400, NO_STORE);
    items.push(it);
  }
  const db = c.env.DB;
  const sql = ledgerStatements(s.vendor.table);
  // One PRIMARY KEY read for the whole request: the url and attempts of each row.
  const ids = JSON.stringify([...new Set(items.map((i) => i.doc_id))]);
  const rows = (await withD1Retry(() => db.prepare(sql.byIds).bind(ids).all<DueRow>(), retry)).results;
  const byId = new Map(rows.map((r) => [r.doc_id, r]));

  const now = new Date();
  const opts: CsafDocOptions = { table: s.vendor.table, now, cap, retryAfter, maxAttempts, retry };
  const result: RunResult = { fetched: 0, upserted: 0, unchanged: 0, errors: [], warnings: [] };
  const counts = { ok: 0, empty: 0, failed: 0, unknown: 0, deferred: 0 };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const row = byId.get(it.doc_id);
    if (!row) {
      counts.unknown += 1;
      continue;
    }
    if (result.upserted >= cap) {
      counts.deferred = items.length - i;
      break;
    }
    const fetched = "error" in it ? { error: it.error } : { body: it.document };
    const outcome = await ingestCsafDocument(db, id, row, fetched, opts, result);
    if (outcome === "stopped") {
      counts.deferred = items.length - i;
      break;
    }
    counts[outcome] += 1;
  }
  return jsonUtf8(
    c,
    { source: id, ...counts, upserted: result.upserted, unchanged: result.unchanged, warnings: (result.warnings ?? []).slice(0, 20) },
    200,
    NO_STORE,
  );
});

export default route;
