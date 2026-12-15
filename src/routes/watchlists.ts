import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { runCheck } from "../check/run";
import { supportsEcosystem } from "../check/match";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../feed/query";
import { jsonUtf8 } from "../lib/http";
import { encryptSecret, loadKek } from "../lib/secret-box";
import { getSettingInt } from "../lib/settings";
import { requireApiKey, type AuthEnv } from "../middleware/auth";
import { keyRateLimit } from "../middleware/ratelimit";
import { newWebhookSecret } from "../queue/sign";
import { FALLBACK_MAX_BODY_BYTES as FALLBACK_CHECK_MAX_BODY_BYTES, readCheckBody } from "./check";
import {
  DEPENDENCY_DELETE_SQL,
  DEPENDENCY_INSERT_SQL,
  DEPENDENCY_LIST_UPDATE_SQL,
  FALLBACK_DEPENDENCY_INSERT_CHUNK,
  MATCH_REWIND_SQL,
  dependencyRow,
} from "../watchlists/dependencies";
import { FALLBACK_MAX_URL_LENGTH, parseDelivery, parseWatchlistBody, type WatchlistFilter } from "../watchlists/filter";
import { buildWatchlistEventsQuery } from "../watchlists/query";
import { stackUpload } from "./watchlists-stack";

// Code fallback only. The live cap is settings.watchlists.max_body_bytes.
export const FALLBACK_MAX_BODY_BYTES = 1_048_576;
// Code fallback only. The live value is settings.webhooks.deliveries_list_limit,
// read as 1..100 (CLAUDE.md rule 8: page cap 100).
export const FALLBACK_DELIVERIES_LIST_LIMIT = 100;
export const DELIVERIES_LIST_MAX = 100;

// One guarded statement: the count check and the insert are atomic, so two
// parallel creates cannot pass plans.max_watchlists. A new list starts at the
// newest feed cursor, so it answers new events only. ?1..?7 as before;
// ?8 delivery, ?9 webhook_url, ?10 webhook_secret (plaintext, only without a
// KEK), ?11 webhook_secret_enc.
export const CREATE_WATCHLIST_SQL = `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, webhook_secret_enc, created_at)
  SELECT ?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(cursor), 0) FROM advisories), COALESCE(?8, 'poll'), ?9, ?10, ?11, ?5
  WHERE (SELECT COUNT(*) FROM watchlists WHERE key_id = ?6) < ?7
  RETURNING cursor`;

// LIMIT is plans.max_watchlists, so the answer is at most that many lists of
// at most MAX_FILTER_BYTES each. Never selects webhook_secret.
export const LIST_WATCHLISTS_SQL =
  "SELECT id, name, filter_json, cursor, delivery, webhook_url, created_at FROM watchlists WHERE key_id = ? ORDER BY created_at, id LIMIT ?";

// Scoped to the caller's key in the same statement. idx_deliveries_watchlist_cursor.
export const DELIVERIES_LIST_SQL = `SELECT d.advisory_id, d.cursor, d.status, d.attempt, d.last_code, d.last_error, d.next_at, d.delivered_at
  FROM deliveries d JOIN watchlists w ON w.id = d.watchlist_id
  WHERE d.watchlist_id = ?1 AND w.key_id = ?2 ORDER BY d.cursor DESC LIMIT ?3`;

// One list with its delivery health (migrations/0023). Never selects
// webhook_secret. Primary key lookup, scoped to the caller's key.
export const GET_WATCHLIST_SQL = `SELECT id, name, filter_json, cursor, delivery, webhook_url, created_at,
  consecutive_failures, paused_at, last_delivery_at, last_delivery_code, dependency_count, dependencies_at
  FROM watchlists WHERE id = ? AND key_id = ?`;

// Clears a pause and the failure count. The rows held while paused are sent by
// the sweep after webhooks.sweep_grace_seconds; enqueue resumes from the
// list cursor, which did not move while paused.
export const RESUME_WATCHLIST_SQL = `UPDATE watchlists SET paused_at = NULL, consecutive_failures = 0
  WHERE id = ? AND key_id = ? RETURNING id, consecutive_failures, paused_at, last_delivery_at, last_delivery_code`;

// TCS-139 item 4: a change of delivery to email (PATCH, or a re-enable after
// an unsubscribe) starts the list at the feed head, so it never mails its
// backlog. Both run before the delivery UPDATE in one batch, and both are
// guarded by the key and by `delivery <> 'email'`: email -> email changes
// nothing, and another key's list is never touched. ?1 list id, ?2 key id.
// The pending rows left from webhook mode or from before an unsubscribe are
// old advisories: they become skipped (idx_deliveries_watchlist_status_next_at).
// ?3 now.
export const EMAIL_SWITCH_SKIP_SQL = `UPDATE deliveries SET status = 'skipped', next_at = ?3, last_error = 'delivery_changed'
  WHERE watchlist_id = ?1 AND status = 'pending'
  AND EXISTS (SELECT 1 FROM watchlists WHERE id = ?1 AND key_id = ?2 AND delivery <> 'email')`;
// The cursor only moves forward (MAX), so an event already read stays read.
export const EMAIL_SWITCH_CURSOR_SQL = `UPDATE watchlists SET cursor = MAX(cursor, (SELECT COALESCE(MAX(cursor), 0) FROM advisories))
  WHERE id = ?1 AND key_id = ?2 AND delivery <> 'email'`;

const WEBHOOKS_OFF = { error: "webhooks not enabled for this plan" };

// The two stored forms of a new webhook secret: [webhook_secret,
// webhook_secret_enc]. With a usable WEBHOOK_KEK only the ciphertext is
// stored (AAD = the list id); without one, the plaintext, as before TCS-82.
async function storedSecret(env: AuthEnv["Bindings"], listId: string, secret: string | null): Promise<[string | null, string | null]> {
  if (secret === null) return [null, null];
  const kek = await loadKek(env, "watchlists");
  return kek ? [null, await encryptSecret(kek, listId, secret)] : [secret, null];
}

const NO_STORE = { "Cache-Control": "no-store" };

type Ctx = Context<AuthEnv>;
const answer = (c: Ctx, body: unknown, status: ContentfulStatusCode = 200) => jsonUtf8(c, body, status, NO_STORE);

interface ListRow {
  id: string;
  name: string;
  filter_json: string;
  cursor: number;
  delivery: string;
  webhook_url: string | null;
  created_at: string;
}

interface HealthRow {
  consecutive_failures: number;
  paused_at: string | null;
  last_delivery_at: string | null;
  last_delivery_code: number | null;
}

// The health fields as answered: the stored columns plus delivery_status.
function healthView(h: HealthRow) {
  const { consecutive_failures, paused_at, last_delivery_at, last_delivery_code } = h;
  return { delivery_status: paused_at === null ? "active" : "paused", consecutive_failures, paused_at, last_delivery_at, last_delivery_code };
}

const watchlists = new Hono<AuthEnv>();

// Auth first, so the per-key counter has a key id; an unknown key is 401 and
// is never counted.
watchlists.use("*", requireApiKey, keyRateLimit);

// The body cap of POST and PATCH (settings.watchlists.max_body_bytes).
const capBody: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const maxSize = await getSettingInt(c.env.DB, "watchlists.max_body_bytes", FALLBACK_MAX_BODY_BYTES);
  return bodyLimit({ maxSize, onError: (c) => answer(c, { error: `body over ${maxSize} bytes` }, 413) })(c, next);
};

const NOT_JSON = Symbol("not json");

// The JSON body and the webhook_url length cap, read in parallel.
async function readBody(c: Ctx): Promise<[unknown, number]> {
  return Promise.all([
    c.req.json().catch(() => NOT_JSON),
    getSettingInt(c.env.DB, "webhooks.max_url_length", FALLBACK_MAX_URL_LENGTH),
  ]);
}

watchlists.post("/", capBody, async (c) => {
  const [body, maxUrlLength] = await readBody(c);
  if (body === NOT_JSON) return answer(c, { error: "body must be JSON" }, 400);
  const parsed = parseWatchlistBody(body, maxUrlLength);
  if (!parsed.ok) return answer(c, { error: parsed.error }, 400);

  const { id: keyId, limits } = c.var.apiKey;
  // The plan gate (plans.webhooks), before any write.
  if (parsed.delivery.delivery === "webhook" && limits.webhooks !== 1) return answer(c, WEBHOOKS_OFF, 403);
  if (parsed.filter.components.length > limits.max_components) {
    return answer(c, { error: "component limit reached", max_components: limits.max_components }, 403);
  }

  const id = "wl_" + crypto.randomUUID();
  const created_at = new Date().toISOString();
  const secret = parsed.delivery.delivery === "webhook" ? newWebhookSecret() : null;
  const [plain, sealed] = await storedSecret(c.env, id, secret);
  const row = await c.env.DB.prepare(CREATE_WATCHLIST_SQL)
    .bind(id, keyId, parsed.name, JSON.stringify(parsed.filter), created_at, keyId, limits.max_watchlists, parsed.delivery.delivery, parsed.delivery.webhook_url, plain, sealed)
    .first<{ cursor: number }>();
  if (!row) return answer(c, { error: "watch list limit reached", max_watchlists: limits.max_watchlists }, 403);

  // The secret is in this answer only; no other route returns it.
  const hook = secret ? { webhook_url: parsed.delivery.webhook_url, webhook_secret: secret } : {};
  return answer(c, { id, name: parsed.name, filter: parsed.filter, cursor: row.cursor, delivery: parsed.delivery.delivery, ...hook, created_at }, 201);
});

// Changes how a list is delivered. A switch to webhook (or a new URL) makes a
// new secret and returns it once; poll clears the URL and the secret.
watchlists.patch("/:id", capBody, async (c) => {
  const [body, maxUrlLength] = await readBody(c);
  if (body === NOT_JSON) return answer(c, { error: "body must be JSON" }, 400);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return answer(c, { error: "body must be a JSON object" }, 400);
  const b = body as Record<string, unknown>;
  if (b.delivery === undefined) return answer(c, { error: "delivery is required" }, 400);
  const parsed = parseDelivery(b, maxUrlLength);
  if (!parsed.ok) return answer(c, { error: parsed.error }, 400);

  const { id: keyId, limits } = c.var.apiKey;
  if (parsed.value.delivery === "webhook" && limits.webhooks !== 1) return answer(c, WEBHOOKS_OFF, 403);

  const id = c.req.param("id");
  const secret = parsed.value.delivery === "webhook" ? newWebhookSecret() : null;
  const [plain, sealed] = await storedSecret(c.env, id, secret);
  // A new delivery setting starts with a clean health record (no pause).
  const db = c.env.DB;
  const update = db
    .prepare(
      "UPDATE watchlists SET delivery = ?, webhook_url = ?, webhook_secret = ?, webhook_secret_enc = ?, paused_at = NULL, consecutive_failures = 0 WHERE id = ? AND key_id = ?",
    )
    .bind(parsed.value.delivery, parsed.value.webhook_url, plain, sealed, id, keyId);
  // One transaction. A switch to email first skips the old pending rows and
  // moves the cursor to the feed head (both no-ops for email -> email).
  const stmts =
    parsed.value.delivery === "email"
      ? [db.prepare(EMAIL_SWITCH_SKIP_SQL).bind(id, keyId, new Date().toISOString()), db.prepare(EMAIL_SWITCH_CURSOR_SQL).bind(id, keyId), update]
      : [update];
  const results = await db.batch(stmts);
  const res = results[results.length - 1];
  if (res.meta.changes === 0) return answer(c, { error: "not found" }, 404);
  const hook = secret ? { webhook_url: parsed.value.webhook_url, webhook_secret: secret } : { webhook_url: null };
  return answer(c, { id, delivery: parsed.value.delivery, ...hook });
});

watchlists.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(LIST_WATCHLISTS_SQL).bind(c.var.apiKey.id, c.var.apiKey.limits.max_watchlists).all<ListRow>();
  return answer(c, {
    watchlists: results.map(({ filter_json, ...r }) => ({ ...r, filter: JSON.parse(filter_json) as WatchlistFilter })),
  });
});

// One list with its filter, delivery health and stored dependency count. 404
// for another key's list.
watchlists.get("/:id", async (c) => {
  const row = await c.env.DB.prepare(GET_WATCHLIST_SQL)
    .bind(c.req.param("id"), c.var.apiKey.id)
    .first<ListRow & HealthRow & { dependency_count: number; dependencies_at: string | null }>();
  if (!row) return answer(c, { error: "not found" }, 404);
  const { filter_json, consecutive_failures, paused_at, last_delivery_at, last_delivery_code, dependency_count, dependencies_at, ...r } = row;
  const health = healthView({ consecutive_failures, paused_at, last_delivery_at, last_delivery_code });
  return answer(c, {
    ...r,
    filter: JSON.parse(filter_json) as WatchlistFilter,
    ...health,
    dependencies: dependency_count,
    dependencies_uploaded_at: dependencies_at,
  });
});

// The body cap of the lockfile upload: the same bodies as POST /v1/check, so
// the same cap (settings.check.max_body_bytes).
const capCheckBody: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const maxSize = await getSettingInt(c.env.DB, "check.max_body_bytes", FALLBACK_CHECK_MAX_BODY_BYTES);
  return bodyLimit({ maxSize, onError: (c) => answer(c, { error: `body over ${maxSize} bytes` }, 413) })(c, next);
};

// Stores the dependency set of a list from a lockfile (TCS-37) and answers the
// /v1/check result for it (one check). Every check and limit runs before the
// write. The replace is one transaction: the old set, the new set, the list's
// count and check cursor, and the match lane rewind. Only dependencies the
// matcher supports are stored; the rest come back in skipped. An upload with
// no supported dependency is a 400 and never empties a set.
watchlists.post("/:id/lockfile", capCheckBody, async (c) => {
  const id = c.req.param("id");
  const { id: keyId, limits } = c.var.apiKey;
  const owned = await c.env.DB.prepare("SELECT 1 AS x FROM watchlists WHERE id = ? AND key_id = ?").bind(id, keyId).first();
  if (!owned) return answer(c, { error: "not found" }, 404);

  const input = await readCheckBody(c);
  if (input instanceof Response) return input;
  const deps = input.dependencies.filter((d) => supportsEcosystem(d.ecosystem));
  if (deps.length === 0) return answer(c, { error: "no dependencies to watch", skipped: input.skipped }, 400);
  if (limits.max_watch_dependencies === null) {
    // Fail closed: a plan row with no limit gets no limit from a code constant.
    console.error(JSON.stringify({ lane: "watchlists", err: "plans.max_watch_dependencies is NULL", key_id: keyId }));
    return answer(c, { error: "internal error" }, 500);
  }
  if (deps.length > limits.max_watch_dependencies) {
    return answer(c, { error: "dependency limit reached", max_watch_dependencies: limits.max_watch_dependencies, dependencies: deps.length }, 413);
  }

  const [result, chunkRaw] = await Promise.all([
    runCheck(c.env.DB, input.dependencies, input.skipped),
    getSettingInt(c.env.DB, "webhooks.dependency_insert_chunk", FALLBACK_DEPENDENCY_INSERT_CHUNK),
  ]);
  const chunk = chunkRaw > 0 ? chunkRaw : FALLBACK_DEPENDENCY_INSERT_CHUNK;
  const rows = deps.map(dependencyRow);
  const now = new Date().toISOString();
  const db = c.env.DB;
  const stmts = [db.prepare(DEPENDENCY_DELETE_SQL).bind(id, keyId)];
  for (let i = 0; i < rows.length; i += chunk) stmts.push(db.prepare(DEPENDENCY_INSERT_SQL).bind(id, keyId, JSON.stringify(rows.slice(i, i + chunk))));
  stmts.push(db.prepare(DEPENDENCY_LIST_UPDATE_SQL).bind(id, keyId, result.feed_cursor, now));
  stmts.push(db.prepare(MATCH_REWIND_SQL).bind(result.feed_cursor, now));
  const res = await db.batch(stmts);
  // The list was deleted after the ownership read: every statement wrote nothing.
  if (res[res.length - 2].meta.changes === 0) return answer(c, { error: "not found" }, 404);
  const stored = res.slice(1, -2).reduce((n, r) => n + r.meta.changes, 0);
  return answer(c, { watchlist_id: id, dependencies: stored, ...result });
});

// Stores the dependency set of a list from a stack (TCS-125). Same body cap.
watchlists.post("/:id/stack", capCheckBody, stackUpload);

// Clears a delivery pause (owner only; the per-key limit applies as on every
// route here). Answers the health fields.
watchlists.post("/:id/resume", async (c) => {
  const row = await c.env.DB.prepare(RESUME_WATCHLIST_SQL)
    .bind(c.req.param("id"), c.var.apiKey.id)
    .first<HealthRow & { id: string }>();
  if (!row) return answer(c, { error: "not found" }, 404);
  return answer(c, { id: row.id, ...healthView(row) });
});

// One transaction: the list's deliveries rows and dependency rows (guarded by
// the key), then the list.
watchlists.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const keyId = c.var.apiKey.id;
  const [, , res] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM deliveries WHERE watchlist_id IN (SELECT id FROM watchlists WHERE id = ? AND key_id = ?)").bind(id, keyId),
    c.env.DB.prepare(DEPENDENCY_DELETE_SQL).bind(id, keyId),
    c.env.DB.prepare("DELETE FROM watchlists WHERE id = ? AND key_id = ?").bind(id, keyId),
  ]);
  if (res.meta.changes === 0) return answer(c, { error: "not found" }, 404);
  return c.body(null, 204);
});

interface DeliveryListRow {
  advisory_id: string;
  cursor: number;
  status: string;
  attempt: number;
  last_code: number | null;
  last_error: string | null;
  next_at: string;
  delivered_at: string | null;
}

// The newest deliveries of one list, by cursor, with status. next_at is the
// next attempt time, so it is shown for pending rows only.
watchlists.get("/:id/deliveries", async (c) => {
  const id = c.req.param("id");
  const keyId = c.var.apiKey.id;
  const [list, limitRaw] = await Promise.all([
    c.env.DB.prepare("SELECT 1 AS x FROM watchlists WHERE id = ? AND key_id = ?").bind(id, keyId).first(),
    getSettingInt(c.env.DB, "webhooks.deliveries_list_limit", FALLBACK_DELIVERIES_LIST_LIMIT),
  ]);
  if (!list) return answer(c, { error: "not found" }, 404);
  const limit = Math.min(Math.max(limitRaw, 1), DELIVERIES_LIST_MAX);
  const { results } = await c.env.DB.prepare(DELIVERIES_LIST_SQL).bind(id, keyId, limit).all<DeliveryListRow>();
  return answer(c, {
    deliveries: results.map(({ next_at, ...r }) => ({ ...r, next_at: r.status === "pending" ? next_at : null })),
  });
});

// Events from the list's stored cursor. Without peek=true the stored cursor
// moves to next_cursor BEFORE the answer is sent; a failed update answers 500
// and no events. The cursor never moves backward.
watchlists.get("/:id/events", async (c) => {
  const q = new URL(c.req.url).searchParams;
  const limitRaw = q.get("limit");
  let limit = DEFAULT_LIMIT;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > MAX_LIMIT) {
      return answer(c, { error: `limit must be an integer from 1 to ${MAX_LIMIT}` }, 400);
    }
    limit = Number(limitRaw);
  }
  const peekRaw = q.get("peek");
  if (peekRaw !== null && peekRaw !== "true" && peekRaw !== "false") return answer(c, { error: "peek must be true or false" }, 400);
  const peek = peekRaw === "true";

  const id = c.req.param("id");
  const keyId = c.var.apiKey.id;
  const list = await c.env.DB.prepare("SELECT filter_json, cursor FROM watchlists WHERE id = ? AND key_id = ?")
    .bind(id, keyId)
    .first<{ filter_json: string; cursor: number }>();
  if (!list) return answer(c, { error: "not found" }, 404);

  const { sql, params } = buildWatchlistEventsQuery(JSON.parse(list.filter_json) as WatchlistFilter, list.cursor, limit);
  const { results } = await c.env.DB.prepare(sql)
    .bind(...params)
    .all<{ cursor: number; doc_json: string }>();
  const has_more = results.length > limit;
  const page = has_more ? results.slice(0, limit) : results;
  const next_cursor = page.length ? page[page.length - 1].cursor : list.cursor;

  if (!peek && page.length) {
    await c.env.DB.prepare("UPDATE watchlists SET cursor = MAX(cursor, ?) WHERE id = ? AND key_id = ?").bind(next_cursor, id, keyId).run();
  }
  return answer(c, { events: page.map((r) => JSON.parse(r.doc_json)), next_cursor, has_more });
});

export default watchlists;
