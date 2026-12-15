// The product backfill write path (TCS-129). scripts/backfill/cvelist-import.mjs
// reads the cvelistV5 bulk zip in GitHub Actions and posts CVE 5 records here
// in batches. Each record goes through the cvelist cron's own normalizer and
// upsertAdvisory (source cvelist), so a re-post is idempotent on (source,
// source_id). Only CVEs that name a product_catalog row are written; the rest
// count as skipped. Progress is the backfill row with ecosystem 'product'.
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Env } from "../env";
import { normalizeCveRecord } from "../ingest/cvelist";
import { upsertAdvisory } from "../ingest/upsert";
import { jsonUtf8 } from "../lib/http";
import { getSettingInt } from "../lib/settings";
import { auth, BACKFILL_GET_SQL, BACKFILL_UPSERT_SQL, FALLBACK_MAX_BATCH, FALLBACK_MAX_BODY_BYTES, FALLBACK_MAX_DOCS } from "./internal-import";

export const PRODUCT_ECOSYSTEM = "product";
const NO_STORE = { "Cache-Control": "no-store" };
// The import is a request, not a cron tick: no D1 overload retry inside it.
// The script retries the whole batch, which is idempotent.
const NO_RETRY = { attempts: 1, baseMs: 0 };

type Ctx = Context<{ Bindings: Env }>;
const answer = (c: Ctx, body: unknown, status: 200 | 400 | 413 = 200) => jsonUtf8(c, body, status, NO_STORE);

interface Body {
  records: unknown[];
  skipped: number;
  last_id: string;
  final: boolean;
  start: boolean;
}

function parseBody(raw: unknown): Body | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "body must be a JSON object";
  const b = raw as Record<string, unknown>;
  if (!Array.isArray(b.records)) return "records must be an array of CVE 5 records";
  if (typeof b.skipped !== "number" || !Number.isInteger(b.skipped) || b.skipped < 0) return "skipped must be a non-negative integer";
  if (typeof b.last_id !== "string" || b.last_id === "") return "last_id must be a non-empty string";
  if (b.final !== undefined && typeof b.final !== "boolean") return "final must be a boolean";
  if (b.start !== undefined && typeof b.start !== "boolean") return "start must be a boolean";
  return { records: b.records, skipped: b.skipped, last_id: b.last_id, final: b.final === true, start: b.start === true };
}

const internalImportProduct = new Hono<{ Bindings: Env }>();
internalImportProduct.use("*", auth);

internalImportProduct.get("/", async (c) => {
  const [maxBatch, row] = await Promise.all([
    getSettingInt(c.env.DB, "import.max_batch", FALLBACK_MAX_BATCH),
    c.env.DB.prepare(BACKFILL_GET_SQL).bind(PRODUCT_ECOSYSTEM).first(),
  ]);
  const zero = { ecosystem: PRODUCT_ECOSYSTEM, started_at: null, done_at: null, imported: 0, unchanged: 0, skipped: 0, last_id: null, coverage_since: null };
  return answer(c, { ...(row ?? zero), max_batch: maxBatch });
});

internalImportProduct.post(
  "/",
  async (c, next) => {
    const maxSize = await getSettingInt(c.env.DB, "import.max_body_bytes", FALLBACK_MAX_BODY_BYTES);
    return bodyLimit({ maxSize, onError: (c) => answer(c, { error: `body over ${maxSize} bytes` }, 413) })(c, next);
  },
  async (c) => {
    let raw: unknown;
    try {
      raw = JSON.parse(await c.req.text());
    } catch {
      return answer(c, { error: "invalid JSON" }, 400);
    }
    const body = parseBody(raw);
    if (typeof body === "string") return answer(c, { error: body }, 400);
    const db = c.env.DB;
    const [maxBatch, maxDocs] = await Promise.all([
      getSettingInt(db, "import.max_batch", FALLBACK_MAX_BATCH),
      getSettingInt(db, "import.max_docs", FALLBACK_MAX_DOCS),
    ]);
    if (body.records.length > maxBatch) return answer(c, { error: `more than ${maxBatch} records in one request (settings import.max_batch)` }, 413);

    const errors: string[] = [];
    const warnings: string[] = [];
    let skipped = body.skipped;
    const normalized: { docs: Awaited<ReturnType<typeof normalizeCveRecord>> }[] = [];
    for (const record of body.records) {
      const id = (record as { cveMetadata?: { cveId?: unknown } })?.cveMetadata?.cveId;
      try {
        const docs = await normalizeCveRecord(db, record, warnings, NO_RETRY);
        if (docs.length === 0) skipped += 1;
        else normalized.push({ docs });
      } catch (err) {
        errors.push(`${typeof id === "string" ? id : "?"}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const docCount = normalized.reduce((n, r) => n + r.docs.length, 0);
    if (docCount > maxDocs) {
      return answer(c, { error: `${docCount} product docs in one request, more than ${maxDocs} (settings import.max_docs); send fewer records`, max_docs: maxDocs, docs: docCount }, 413);
    }

    let imported = 0;
    let unchanged = 0;
    let oldest: string | null = null;
    for (const r of normalized) {
      let wrote = false;
      for (const { doc, sourceId } of r.docs) {
        const outcome = await upsertAdvisory(db, doc, { source: "cvelist", source_id: sourceId });
        if (outcome !== "unchanged") wrote = true;
        if (doc.published_at && (oldest === null || doc.published_at < oldest)) oldest = doc.published_at;
      }
      if (wrote) imported += 1;
      else unchanged += 1;
    }
    const row = await db
      .prepare(BACKFILL_UPSERT_SQL)
      .bind(PRODUCT_ECOSYSTEM, new Date().toISOString(), imported, unchanged, skipped, body.last_id, body.final ? 1 : 0, oldest, body.start ? 1 : 0)
      .first<{ done_at: string | null }>();
    return answer(c, { imported, unchanged, skipped, errors, warnings, last_id: body.last_id, done_at: row?.done_at ?? null });
  },
);

export default internalImportProduct;
