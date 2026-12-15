// The product history backfill write path (TCS-129). scripts/backfill/
// cvelist-import.mjs reads the CVE List v5 bulk zip in GitHub Actions and
// posts the CVE 5 records here in batches. Each record goes through the cron's
// own cvelist normalizer (resolve + docsOf) and upsertAdvisory with source
// "cvelist", so the import is idempotent on (source, source_id) and writes only
// enabled catalog products. A record with no catalog product is skipped.
// No alert: this route writes advisories only. The dependency match pass drops
// an advisory published before webhooks.max_event_age_days (30) as history.
// The backfill row (ecosystem "product") is written last, so last_id never
// passes a record that was not written.
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Env } from "../env";
import { D1_RETRY_DEFAULTS } from "../ingest/d1-retry";
import { docsOf, keysOf, resolve, type CveAffected } from "../ingest/cvelist";
import { PRODUCT_HISTORY_DONE_ALL_SQL } from "../check/product";
import { InvalidAdvisoryError, upsertAdvisory } from "../ingest/upsert";
import { jsonUtf8 } from "../lib/http";
import { getSettingInt } from "../lib/settings";
import { auth, BACKFILL_GET_SQL, BACKFILL_UPSERT_SQL, FALLBACK_MAX_BATCH, FALLBACK_MAX_BODY_BYTES } from "./internal-import";

const ECOSYSTEM = "product";
const NO_STORE = { "Cache-Control": "no-store" };

const route = new Hono<{ Bindings: Env }>();
route.use("*", auth);

route.get("/", async (c) => {
  const [maxBatch, row] = await Promise.all([
    getSettingInt(c.env.DB, "import.max_batch", FALLBACK_MAX_BATCH),
    c.env.DB.prepare(BACKFILL_GET_SQL).bind(ECOSYSTEM).first(),
  ]);
  const base = { ecosystem: ECOSYSTEM, started_at: null, done_at: null, imported: 0, unchanged: 0, skipped: 0, last_id: null, coverage_since: null };
  return jsonUtf8(c, { ...base, ...(row ?? {}), max_batch: maxBatch }, 200, NO_STORE);
});

route.post(
  "/",
  async (c, next) => {
    const maxSize = await getSettingInt(c.env.DB, "import.max_body_bytes", FALLBACK_MAX_BODY_BYTES);
    return bodyLimit({ maxSize, onError: (c) => jsonUtf8(c, { error: `body over ${maxSize} bytes` }, 413, NO_STORE) })(c, next);
  },
  async (c) => {
    let raw: unknown;
    try {
      raw = JSON.parse(await c.req.text());
    } catch {
      return jsonUtf8(c, { error: "invalid JSON" }, 400, NO_STORE);
    }
    const b = (raw ?? {}) as Record<string, unknown>;
    if (!Array.isArray(b.records)) return jsonUtf8(c, { error: "records must be an array of CVE 5 records" }, 400, NO_STORE);
    if (typeof b.last_id !== "string" || b.last_id === "") return jsonUtf8(c, { error: "last_id must be a non-empty string" }, 400, NO_STORE);
    const skippedIn = typeof b.skipped === "number" && Number.isInteger(b.skipped) && b.skipped >= 0 ? b.skipped : 0;
    const db = c.env.DB;
    const maxBatch = await getSettingInt(db, "import.max_batch", FALLBACK_MAX_BATCH);
    if (b.records.length > maxBatch) return jsonUtf8(c, { error: `more than ${maxBatch} records in one request (settings import.max_batch)` }, 413, NO_STORE);

    const affectedOf = (r: unknown) => {
      const a = (r as { containers?: { cna?: { affected?: unknown } } } | null)?.containers?.cna?.affected;
      return (Array.isArray(a) ? a : []) as CveAffected[];
    };
    // One alias read for the whole batch.
    const resolved = await resolve(db, b.records.flatMap((r) => affectedOf(r).flatMap(keysOf)), D1_RETRY_DEFAULTS);
    let imported = 0;
    let unchanged = 0;
    let skipped = skippedIn;
    let oldest: string | null = null;
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const record of b.records) {
      const state = (record as { cveMetadata?: { state?: string } } | null)?.cveMetadata?.state;
      if (state === "REJECTED") {
        skipped += 1;
        continue;
      }
      let docs;
      try {
        docs = docsOf(record, resolved, warnings);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        continue;
      }
      if (docs.length === 0) {
        skipped += 1;
        continue;
      }
      let wrote = false;
      let failed = false;
      for (const { doc, sourceId } of docs) {
        try {
          if ((await upsertAdvisory(db, doc, { source: "cvelist", source_id: sourceId })) !== "unchanged") wrote = true;
        } catch (err) {
          if (!(err instanceof InvalidAdvisoryError)) throw err;
          errors.push(`${sourceId}: ${err.message}`);
          failed = true;
        }
        if (oldest === null || doc.published_at < oldest) oldest = doc.published_at;
      }
      if (wrote) imported += 1;
      else if (!failed) unchanged += 1;
    }
    // TCS-144: a batch with errors never advances the cursor and never ends the
    // run. last_id binds NULL, so the upsert keeps the stored cursor (or resets
    // it on start) and a resume resends the failed batch.
    const failed = errors.length > 0;
    const final = b.final === true && !failed ? 1 : 0;
    const start = b.start === true ? 1 : 0;
    const res = await db.prepare(BACKFILL_UPSERT_SQL).bind(ECOSYSTEM, new Date().toISOString(), imported, unchanged, skipped, failed ? null : b.last_id, final, oldest, start).first<{ last_id: string; done_at: string | null }>();
    // TCS-144: the final batch with 0 errors marks the history of each product
    // that received records and has a CNA alias. scripts/backfill/cvelist-import.mjs
    // stops at the first batch with errors; the route also refuses to move the
    // cursor past such a batch, so a resume resends it before any final mark.
    if (final === 1) await db.prepare(PRODUCT_HISTORY_DONE_ALL_SQL).run();
    return jsonUtf8(c, { ecosystem: ECOSYSTEM, imported, unchanged, skipped, errors, warnings: warnings.slice(0, 20), last_id: res?.last_id ?? (failed ? null : b.last_id), done_at: res?.done_at ?? null }, 200, NO_STORE);
  },
);

export default route;
