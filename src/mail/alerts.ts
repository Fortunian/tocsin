// TCS-126: email delivery of watch list alerts. One plain-text mail per email
// list per cron tick, to the confirmed email of the key that owns the list.
// sendAlertEmails runs in the ingest cron after the sweep (src/cron/run.ts).
// deliveries stays the exactly-once gate: claim (lease) -> reserve the caps ->
// send through the seam (getMailer) -> mark delivered. 'delivered' is written
// only after the send resolved. A failed send refunds the caps and retries the
// rows with webhooks.backoff_seconds.
// TCS-139 (exactly once): before the send, the group of rows gets a send_key
// (sha256 of the list id and the sorted advisory ids). The provider gets it as
// the idempotency key, and a group left 'sending' or retried after an
// ambiguous answer is re-sent only with that key, so a repeat is deduped by
// the provider. A 429/5xx uses no attempt: the rows wait and the pass stops.

import type { AffectedItem } from "../check/run";
import type { Env } from "../env";
import { getSettingInt, getSettingIntList } from "../lib/settings";
import { getSettingText } from "../lib/settings-text";
import { FALLBACK_BACKOFF_SECONDS } from "../queue/run";
import { FALLBACK_DAILY_SEND_CAP, FALLBACK_DKIM_DOMAIN, FALLBACK_DKIM_SELECTOR, FALLBACK_FROM_ADDRESS, FALLBACK_MAIL_PROVIDER } from "../routes/keys";
import type { Advisory } from "../schema/advisory";
import type { WatchlistFilter } from "../watchlists/filter";
import { sha256Hex } from "../middleware/auth";
import { type AlertCap, type AlertCaps, type AlertWindows, refundAlertSend, reserveAlertSend } from "./send-caps";
import { mailboxOf } from "./mailbox";
import { type AlertItem, renderAlertEmail, unsubscribeUrl } from "./alert-text";
import { MAIL_WARNING_SQL, resolveDkim } from "./dkim";
import { type Mailer, MailSendError, classifyMailError, getMailer, providerSignsDkim } from "./send";
import { loadUnsubscribeKey, unsubscribeToken } from "./unsubscribe-token";

// Code fallbacks only. The live values are settings rows (migrations/0037_email_delivery.sql).
// settings.mail.alerts_per_key_per_day: most alert mails per mailbox per UTC day
// (TCS-139: plus-aliases of one mailbox share it; one key has one mailbox).
export const FALLBACK_ALERTS_PER_KEY_PER_DAY = 20;
// settings.mail.alerts_daily_cap (migrations/0047_mail_alert_hardening.sql): most
// alert mails per UTC day, all lists. Must be below settings.mail.daily_send_cap,
// so key-confirmation mail keeps a reserve.
export const FALLBACK_ALERTS_DAILY_CAP = 400;
// settings.mail.alerts_lists_per_tick: most email lists one cron tick mails.
export const FALLBACK_ALERTS_LISTS_PER_TICK = 200;
// settings.mail.alerts_max_items: most advisories in one alert mail.
export const FALLBACK_ALERTS_MAX_ITEMS = 100;
// settings.mail.alerts_lease_seconds: how long a claimed (sending) row is held.
export const FALLBACK_ALERTS_LEASE_SECONDS = 300;
// settings.mail.unsubscribe_base_url: origin of the unsubscribe link in the mail.
export const FALLBACK_UNSUBSCRIBE_BASE_URL = "https://tocsin.sh";
// settings.mail.send_timeout_ms (migrations/0047_mail_alert_hardening.sql): the
// fetch timeout of one alert send. Must be below the lease (mail.alerts_lease_seconds).
export const FALLBACK_SEND_TIMEOUT_MS = 10_000;
// settings.mail.send_interval_ms (migrations/0047): the wait between two alert
// sends of one pass, to keep to the provider's rate (ASSUMPTION A5: 2 per second).
export const FALLBACK_SEND_INTERVAL_MS = 500;
// settings.mail.provider_retry_seconds (migrations/0047): how long rows wait
// after a provider 429/5xx. The attempt count does not change.
export const FALLBACK_PROVIDER_RETRY_SECONDS = 300;

// Claims the due rows of one email list: at most ?4 rows move to 'sending'
// with next_at = the lease end. A 'sending' row whose lease ended is claimed
// again. ?1 watchlist_id, ?2 now ISO, ?3 lease end ISO, ?4 cap.
// C1: the EXISTS guard (a primary-key probe of watchlists) claims nothing when
// the list left email mode or was paused after the list read, so its rows stay
// pending for the webhook sweep and are never marked failed as no_recipient.
// The inner read walks idx_deliveries_watchlist_status_next_at (migration 0037)
// in index order: pending rows first, the oldest due first, then expired
// leases. ORDER BY cursor would make SQLite pick idx_deliveries_watchlist_cursor
// and read every row of the list (tests/mail/alert-plan.tcs-126.test.ts).
// TCS-139: only rows with no send_key. A row with a key belongs to a mail
// that may have gone out; ALERT_GROUP_CLAIM_SQL re-sends it with that key.
export const ALERT_CLAIM_SQL = `UPDATE deliveries SET status = 'sending', next_at = ?3
WHERE watchlist_id = ?1 AND advisory_id IN (
  SELECT advisory_id FROM deliveries
  WHERE watchlist_id = ?1 AND status IN ('pending', 'sending') AND next_at <= ?2 AND send_key IS NULL
  ORDER BY status, next_at LIMIT ?4)
  AND EXISTS (SELECT 1 FROM watchlists w WHERE w.id = ?1 AND w.delivery = 'email' AND w.paused_at IS NULL)
RETURNING advisory_id, attempt, affected_json`;

// TCS-139: claims ONE stored send_key group of the list, once any row of it is
// due. It takes EVERY open row of that key (pending at any next_at, or
// sending with an ended lease), so each send under one key carries the same
// rows: a group whose rows got split next_at values (retries per attempt) is
// never re-sent as a part, and a provider 409 invalid_idempotent_request
// always refers to a mail that held these rows. If any row of the key is
// 'sending' under a live lease, nothing is claimed. The reads walk
// idx_deliveries_watchlist_status_next_at within one list, like ALERT_CLAIM_SQL.
// A group is never larger than mail.alerts_max_items: it was stamped from one claim.
// ?1 watchlist_id, ?2 now ISO, ?3 lease end ISO.
export const ALERT_GROUP_CLAIM_SQL = `WITH k AS (
    SELECT send_key FROM deliveries
    WHERE watchlist_id = ?1 AND status IN ('pending', 'sending') AND next_at <= ?2 AND send_key IS NOT NULL
    ORDER BY status, next_at LIMIT 1)
UPDATE deliveries SET status = 'sending', next_at = ?3
WHERE watchlist_id = ?1 AND status IN ('pending', 'sending')
  AND send_key = (SELECT send_key FROM k)
  AND (status = 'pending' OR next_at <= ?2)
  AND NOT EXISTS (SELECT 1 FROM deliveries s
    WHERE s.watchlist_id = ?1 AND s.status = 'sending' AND s.next_at > ?2 AND s.send_key = (SELECT send_key FROM k))
  AND EXISTS (SELECT 1 FROM watchlists w WHERE w.id = ?1 AND w.delivery = 'email' AND w.paused_at IS NULL)
RETURNING advisory_id, attempt, affected_json, send_key`;

// Puts the claimed rows of one list back to 'pending' after a refused cap
// reserve: next_at = the next UTC midnight, last_error names the cap, attempt
// unchanged. Guarded by the lease, so a row another tick claimed is not touched.
// ?1 next_at, ?2 last_error, ?3 watchlist_id, ?4 lease end ISO, ?5 JSON array of advisory ids.
export const ALERT_HOLD_SQL = `UPDATE deliveries SET status = 'pending', next_at = ?1, last_error = ?2
WHERE watchlist_id = ?3 AND status = 'sending' AND next_at = ?4
  AND advisory_id IN (SELECT value FROM json_each(?5))`;

// The three send_counters windows of one alert mail to this address on this
// UTC day. The mailbox window holds a hash of the mailbox, never the address.
export async function alertWindows(email: string, now: Date): Promise<AlertWindows> {
  const day = now.toISOString().slice(0, 10);
  return { box: `alertbox:${await sha256Hex(mailboxOf(email))}:${day}`, alertDay: `alertday:${day}`, day: `day:${day}` };
}

const HOLD_ERROR: Record<AlertCap, string> = { mailbox: "mail_cap_mailbox", alerts_day: "mail_cap_alerts_day", day: "mail_cap_day" };

// The first instant of the next UTC day, as an ISO string.
export function nextUtcMidnight(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

export interface CapStep {
  keyId: string;
  email: string;
  watchlistId: string;
  advisoryIds: string[];
  lease: string;
  caps: AlertCaps;
  now: Date;
}

export type CapStepResult = { reserved: true; windows: AlertWindows } | { reserved: false; cap: AlertCap };

// Dedup before spend: reserve the three send_counters windows before the
// metered send. Refused: the claimed rows wait for the next UTC day, one warn
// line is logged, and for the alert day cap and the total day cap the sources
// row 'mail' gets the warning and one alert line. Nothing is sent on a refusal.
export async function reserveOrHold(db: D1Database, s: CapStep): Promise<CapStepResult> {
  const windows = await alertWindows(s.email, s.now);
  const nowIso = s.now.toISOString();
  const r = await reserveAlertSend(db, windows, s.caps, nowIso);
  if (r.reserved) return { reserved: true, windows };

  const cap = r.cap;
  await db.prepare(ALERT_HOLD_SQL).bind(nextUtcMidnight(s.now), HOLD_ERROR[cap], s.watchlistId, s.lease, JSON.stringify(s.advisoryIds)).run();
  console.warn(JSON.stringify({ lane: "mail-alerts", warn: "alert_cap_hit", cap, key_id: s.keyId, rows: s.advisoryIds.length }));
  const day = nowIso.slice(0, 10);
  if (cap === "alerts_day") {
    await db.prepare(MAIL_WARNING_SQL).bind(`alert mail cap hit on ${day}: ${s.caps.alertDay} alert mails sent; alert mail waits for the next UTC day`, nowIso).run();
    console.error(JSON.stringify({ lane: "mail-alerts", alert: "alerts_daily_cap_hit", cap: s.caps.alertDay }));
  } else if (cap === "day") {
    await db.prepare(MAIL_WARNING_SQL).bind(`daily send cap hit on ${day}: ${s.caps.day} mails sent; alert mail waits for the next UTC day`, nowIso).run();
    console.error(JSON.stringify({ lane: "mail-alerts", alert: "daily_send_cap_hit", cap: s.caps.day }));
  }
  return { reserved: false, cap };
}

// ---- The send pass (T6) ----

// The email lists that have due rows, bounded by settings.mail.alerts_lists_per_tick.
// C2: the measured EXPLAIN (tests/mail/alert-plan.tcs-126.test.ts) drives on
// idx_watchlists_delivery (delivery, id) for the email lists and probes
// deliveries through idx_deliveries_watchlist_status_next_at (migration 0037)
// per list; never a bare SCAN of deliveries. ?1 now ISO, ?2 cap. A 'sending'
// row whose lease ended is due again.
export const ALERT_LISTS_SQL = `SELECT DISTINCT d.watchlist_id FROM deliveries d
WHERE d.status IN ('pending', 'sending') AND d.next_at <= ?1
  AND d.watchlist_id IN (SELECT id FROM watchlists WHERE delivery = 'email' AND paused_at IS NULL)
LIMIT ?2`;

// The list and the confirmed email of the key that owns it, by primary keys.
// No row (list gone or no longer an email list) or no key: no recipient.
export const ALERT_LOAD_SQL = `SELECT w.name, w.filter_json, w.key_id, k.email FROM watchlists w
LEFT JOIN api_keys k ON k.id = w.key_id
WHERE w.id = ?1 AND w.delivery = 'email'`;

// The stored advisories of the claimed rows, by primary key. ?1 JSON array of ids.
export const ALERT_DOCS_SQL = "SELECT id, doc_json FROM advisories WHERE id IN (SELECT value FROM json_each(?1))";

// Every result write is guarded by the lease: a row another tick claimed
// again keeps its state. ?2 watchlist_id, ?3 lease end ISO, ?4 JSON array of advisory ids.
const LEASE_GUARD = "WHERE watchlist_id = ?2 AND status = 'sending' AND next_at = ?3 AND advisory_id IN (SELECT value FROM json_each(?4))";
// ?1 delivered_at.
export const ALERT_DELIVERED_SQL = `UPDATE deliveries SET status = 'delivered', delivered_at = ?1, last_code = NULL, last_error = NULL, attempt = attempt + 1 ${LEASE_GUARD}`;
// ?1 next_at; ?5 attempt of the rows this statement moves (rows with another attempt keep theirs).
export const ALERT_RETRY_SQL = `UPDATE deliveries SET status = 'pending', next_at = ?1, last_error = 'mail_send', attempt = attempt + 1 ${LEASE_GUARD} AND attempt = ?5`;
// ?1 next_at (the time of the failure); ?5 last_error; ?6 attempt, or -1 for every claimed row.
export const ALERT_FAILED_SQL = `UPDATE deliveries SET status = 'failed', next_at = ?1, last_error = ?5, attempt = attempt + 1 ${LEASE_GUARD} AND (?6 = -1 OR attempt = ?6)`;
// TCS-139: binds the rows of one mail to its idempotency key, before the send. ?1 send_key.
export const ALERT_STAMP_SQL = `UPDATE deliveries SET send_key = ?1 ${LEASE_GUARD}`;
// TCS-139: a provider 429/5xx. The rows wait, attempt unchanged, key kept.
// ?1 next_at; ?5 last_error ('mail_provider_<status>').
export const ALERT_DEFER_SQL = `UPDATE deliveries SET status = 'pending', next_at = ?1, last_error = ?5 ${LEASE_GUARD}`;
// TCS-139: a rejected send (other 4xx) did not go out; the key is dropped, so
// the retry is a fresh mail and is never mistaken for an accepted one. ?1 unused (NULL).
export const ALERT_UNKEY_SQL = `UPDATE deliveries SET send_key = ?1 ${LEASE_GUARD}`;
// A sent mail: the list shows when it last got one. An email list has no HTTP code.
export const ALERT_LIST_DELIVERED_SQL = "UPDATE watchlists SET last_delivery_at = ?1, last_delivery_code = NULL WHERE id = ?2";

export interface AlertDeps {
  // Test seam: a mailer to use in place of getMailer(). The PR suite passes a
  // failing one; production passes nothing.
  mailer?: Mailer | null;
  // Test seam (TCS-139): the time of one list's claim. Production: the pass
  // time plus the wall time spent since the pass started.
  clock?: () => Date;
  // Test seam (TCS-139): the wait between two sends. Production: scheduler.wait.
  sleep?: (ms: number) => Promise<void>;
}

export interface AlertSummary {
  lists: number;
  emails: number;
  rows: number;
  capped: number;
  send_errors: number;
}

interface Knobs {
  provider: string;
  from: string;
  caps: AlertCaps;
  listsPerTick: number;
  maxItems: number;
  leaseSeconds: number;
  baseUrl: string;
  backoff: number[];
  dkimDomain: string;
  dkimSelector: string;
  sendTimeoutMs: number;
  sendIntervalMs: number;
  providerRetrySeconds: number;
}

async function readKnobs(db: D1Database): Promise<Knobs> {
  const [provider, from, dayCap, keyCap, alertsDayCap, listsPerTick, maxItems, leaseSeconds, baseUrl, backoff, dkimDomain, dkimSelector, sendTimeoutMs, sendIntervalMs, providerRetrySeconds] = await Promise.all([
    getSettingText(db, "mail.provider", FALLBACK_MAIL_PROVIDER),
    getSettingText(db, "mail.from_address", FALLBACK_FROM_ADDRESS),
    getSettingInt(db, "mail.daily_send_cap", FALLBACK_DAILY_SEND_CAP),
    getSettingInt(db, "mail.alerts_per_key_per_day", FALLBACK_ALERTS_PER_KEY_PER_DAY),
    getSettingInt(db, "mail.alerts_daily_cap", FALLBACK_ALERTS_DAILY_CAP),
    getSettingInt(db, "mail.alerts_lists_per_tick", FALLBACK_ALERTS_LISTS_PER_TICK),
    getSettingInt(db, "mail.alerts_max_items", FALLBACK_ALERTS_MAX_ITEMS),
    getSettingInt(db, "mail.alerts_lease_seconds", FALLBACK_ALERTS_LEASE_SECONDS),
    getSettingText(db, "mail.unsubscribe_base_url", FALLBACK_UNSUBSCRIBE_BASE_URL),
    getSettingIntList(db, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS),
    getSettingText(db, "mail.dkim_domain", FALLBACK_DKIM_DOMAIN),
    getSettingText(db, "mail.dkim_selector", FALLBACK_DKIM_SELECTOR),
    getSettingInt(db, "mail.send_timeout_ms", FALLBACK_SEND_TIMEOUT_MS),
    getSettingInt(db, "mail.send_interval_ms", FALLBACK_SEND_INTERVAL_MS),
    getSettingInt(db, "mail.provider_retry_seconds", FALLBACK_PROVIDER_RETRY_SECONDS),
  ]);
  return {
    provider,
    from,
    caps: { box: keyCap, alertDay: alertsDayCap, day: dayCap },
    listsPerTick,
    maxItems,
    leaseSeconds,
    baseUrl,
    backoff,
    dkimDomain,
    dkimSelector,
    sendTimeoutMs,
    sendIntervalMs,
    providerRetrySeconds,
  };
}

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function parseAffected(raw: string | null): AffectedItem[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) && v.length ? (v as AffectedItem[]) : null;
  } catch {
    return null;
  }
}

interface ClaimedRow {
  advisory_id: string;
  attempt: number;
  affected_json: string | null;
  send_key?: string | null;
}

interface PassCtx {
  db: D1Database;
  k: Knobs;
  mailer: Mailer;
  unsubscribeKey: CryptoKey;
  clock: () => Date;
  sleep: (ms: number) => Promise<void>;
  sum: AlertSummary;
  // Sends started in this pass (shared by every list); every send after the first waits mail.send_interval_ms.
  pace: { sends: number };
}

// One list: the pass context plus this list's own claim time.
interface ListCtx extends PassCtx {
  now: Date;
}

// "stop": the provider asked us to back off (429/5xx); no more lists this pass.
type ListOutcome = "next" | "stop";

// The idempotency key of one alert mail: sha256 hex of the list id and the
// sorted advisory ids (the ticket's formula, for a first send: attempt 0).
// TCS-139 T10b: after a rejected send the key is cleared and the rows carry
// attempt >= 1, so "\n#<attempt>" is added. The next fresh claim then cannot
// reuse a key the provider kept for a mail it never accepted (that would come
// back as 409 invalid_idempotent_request and read as "already sent").
export function alertSendKey(watchlistId: string, advisoryIds: string[], attempt = 0): Promise<string> {
  const base = `${watchlistId}\n${[...advisoryIds].sort().join("\n")}`;
  return sha256Hex(attempt > 0 ? `${base}\n#${attempt}` : base);
}

// One list: claim and load, reserve, stamp the send key, send, write the result.
async function mailList(c: ListCtx, watchlistId: string): Promise<ListOutcome> {
  const nowIso = c.now.toISOString();
  // TCS-139: the lease starts at this list's own claim time, not the pass start.
  const lease = new Date(c.now.getTime() + c.k.leaseSeconds * 1000).toISOString();
  // A group that may have gone out (left 'sending', or retried after an
  // ambiguous answer) goes first, with its stored key; else a fresh claim.
  const [group, load] = await c.db.batch([
    c.db.prepare(ALERT_GROUP_CLAIM_SQL).bind(watchlistId, nowIso, lease),
    c.db.prepare(ALERT_LOAD_SQL).bind(watchlistId),
  ]);
  let rows = group.results as unknown as ClaimedRow[];
  let storedKey: string | null = rows[0]?.send_key ?? null;
  if (rows.length === 0) {
    rows = (await c.db.prepare(ALERT_CLAIM_SQL).bind(watchlistId, nowIso, lease, c.k.maxItems).all<ClaimedRow>()).results;
    storedKey = null;
  }
  if (rows.length === 0) return "next";
  const ids = rows.map((r) => r.advisory_id);
  const idsJson = JSON.stringify(ids);
  c.sum.rows += rows.length;
  const list = (load.results as unknown as Array<{ name: string; filter_json: string; key_id: string; email: string | null }>)[0];

  // No recipient: the key or the list is gone, or the list left email mode. Nothing is sent.
  if (!list?.email) {
    const failed = await c.db.prepare(ALERT_FAILED_SQL).bind(nowIso, watchlistId, lease, idsJson, "no_recipient", -1).run();
    await warnFailed(c.db, c.now, failed.meta.changes, "no_recipient");
    console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id: watchlistId, err: "no_recipient", rows: rows.length }));
    return "next";
  }

  const cap = await reserveOrHold(c.db, { keyId: list.key_id, email: list.email, watchlistId, advisoryIds: ids, lease, caps: c.k.caps, now: c.now });
  if (!cap.reserved) {
    c.sum.capped += 1;
    return "next";
  }

  const { results: docRows } = await c.db.prepare(ALERT_DOCS_SQL).bind(idsJson).all<{ id: string; doc_json: string }>();
  const docs = new Map(docRows.map((d) => [d.id, JSON.parse(d.doc_json) as Advisory]));
  const items: AlertItem[] = rows.flatMap((r) => {
    const doc = docs.get(r.advisory_id);
    return doc ? [{ doc, affected: parseAffected(r.affected_json) }] : [];
  });
  const missing = ids.filter((id) => !docs.has(id));
  if (missing.length) {
    // Rule 10: a mail states only stored facts. A row with no stored advisory is not mailed.
    const failed = await c.db.prepare(ALERT_FAILED_SQL).bind(nowIso, watchlistId, lease, JSON.stringify(missing), "advisory_missing", -1).run();
    await warnFailed(c.db, c.now, failed.meta.changes, "advisory_missing");
    console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id: watchlistId, err: "advisory_missing", rows: missing.length }));
  }
  const sendIds = ids.filter((id) => docs.has(id));
  const sendIdsJson = JSON.stringify(sendIds);
  if (items.length === 0) {
    await refundAlertSend(c.db, cap.windows);
    return "next";
  }

  // Dedup before spend: the rows carry the key before the provider sees it.
  // A stamp that moves fewer rows (another tick took them) throws: nothing was sent.
  const maxAttempt = rows.reduce((m, r) => (docs.has(r.advisory_id) ? Math.max(m, r.attempt) : m), 0);
  const sendKey = storedKey ?? (await alertSendKey(watchlistId, sendIds, maxAttempt));
  if (!storedKey) {
    const stamp = await c.db.prepare(ALERT_STAMP_SQL).bind(sendKey, watchlistId, lease, sendIdsJson).run();
    if (stamp.meta.changes !== sendIds.length) {
      await refundAlertSend(c.db, cap.windows);
      throw new Error(`send_key stamp moved ${stamp.meta.changes} of ${sendIds.length} rows`);
    }
  }

  const token = await unsubscribeToken(c.unsubscribeKey, watchlistId);
  const mail = renderAlertEmail({
    list: { id: watchlistId, name: list.name, filter: JSON.parse(list.filter_json) as WatchlistFilter },
    items,
    baseUrl: c.k.baseUrl,
    unsubscribeToken: token,
  });
  // RFC 8058 one-click: the mail client POSTs this URL with body
  // List-Unsubscribe=One-Click; POST /v1/unsubscribe reads list and token from the query.
  const headers = { "List-Unsubscribe": `<${unsubscribeUrl(c.k.baseUrl, watchlistId, token)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };

  // Pace the pass to the provider's rate: wait before every send but the first.
  if (c.pace.sends > 0 && c.k.sendIntervalMs > 0) await c.sleep(c.k.sendIntervalMs);
  c.pace.sends += 1;

  let outcome: ReturnType<typeof classifyMailError> | "sent" = "sent";
  let sendErr: unknown = null;
  try {
    await c.mailer.send({ to: list.email, from: c.k.from, subject: mail.subject, text: mail.text, headers, idempotencyKey: sendKey });
  } catch (err) {
    sendErr = err;
    outcome = classifyMailError(err);
  }

  if (outcome === "sent" || outcome === "already_sent") {
    // Sent (or the provider says this key's mail was accepted before). Only
    // now is a row 'delivered'. A fault in this write leaves the rows
    // 'sending' with their key; a later tick re-sends with the same key and
    // the provider answers without a second mail.
    const done = c.now.toISOString();
    await c.db.batch([
      c.db.prepare(ALERT_DELIVERED_SQL).bind(done, watchlistId, lease, sendIdsJson),
      c.db.prepare(ALERT_LIST_DELIVERED_SQL).bind(done, watchlistId),
    ]);
    c.sum.emails += 1;
    return "next";
  }

  // The mail did not go out (or it is not known): give the cap slots back.
  c.sum.send_errors += 1;
  await refundAlertSend(c.db, cap.windows);
  const sentRows = rows.filter((r) => docs.has(r.advisory_id));
  if (outcome === "transient") {
    // 429/5xx: the provider did not take it. No attempt is used; the rows wait
    // mail.provider_retry_seconds with their key, and the pass stops (back off).
    const status = sendErr instanceof MailSendError ? sendErr.status : 0;
    const nextAt = new Date(c.now.getTime() + c.k.providerRetrySeconds * 1000).toISOString();
    await c.db.prepare(ALERT_DEFER_SQL).bind(nextAt, watchlistId, lease, sendIdsJson, `mail_provider_${status}`).run();
    console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id: watchlistId, err: `mail_provider: ${errText(sendErr)}`, rows: sendIds.length, action: "back_off" }));
    return "stop";
  }
  // ambiguous (timeout, network): the key stays, so the retry carries it.
  // rejected (other 4xx): the key is dropped first; the retry is a fresh mail.
  const stmts = outcome === "rejected" ? [c.db.prepare(ALERT_UNKEY_SQL).bind(null, watchlistId, lease, sendIdsJson)] : [];
  const retry = retryStatements(c, watchlistId, lease, sentRows);
  const results = await c.db.batch([...stmts, ...retry.map((r) => r.stmt)]);
  const failedRows = retry.reduce((n, r, i) => n + (r.failed ? (results[stmts.length + i]?.meta.changes ?? 0) : 0), 0);
  await warnFailed(c.db, c.now, failedRows, "mail_send");
  console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id: watchlistId, err: `mail_send: ${errText(sendErr)}`, class: outcome, rows: sendIds.length }));
  return "next";
}

// One statement per distinct attempt value: a row with attempts left goes back
// to 'pending' at backoff[attempt]; a row past the last step is 'failed'.
function retryStatements(c: ListCtx, watchlistId: string, lease: string, rows: ClaimedRow[]): Array<{ stmt: D1PreparedStatement; failed: boolean }> {
  const nowIso = c.now.toISOString();
  const byAttempt = new Map<number, string[]>();
  for (const r of rows) byAttempt.set(r.attempt, [...(byAttempt.get(r.attempt) ?? []), r.advisory_id]);
  return [...byAttempt].map(([attempt, ids]) => {
    const json = JSON.stringify(ids);
    if (attempt + 1 > c.k.backoff.length) return { stmt: c.db.prepare(ALERT_FAILED_SQL).bind(nowIso, watchlistId, lease, json, "mail_send", attempt), failed: true };
    const nextAt = new Date(c.now.getTime() + c.k.backoff[attempt] * 1000).toISOString();
    return { stmt: c.db.prepare(ALERT_RETRY_SQL).bind(nextAt, watchlistId, lease, json, attempt), failed: false };
  });
}

// TCS-139 item 5: rows that a statement moved to 'failed' write the sources
// row 'mail' warning (shown by /v1/status). Count and reason only: never an
// email, and never the list id (T10a: /v1/status is public, so a list id of
// one tenant must not show to another; the caller's log line carries it).
// Written only when the statement moved rows (meta.changes > 0). A fault here
// is logged: the rows are already 'failed' and stay so.
async function warnFailed(db: D1Database, now: Date, rows: number, reason: string): Promise<void> {
  if (rows <= 0) return;
  try {
    await db.prepare(MAIL_WARNING_SQL).bind(`alert mail failed: ${rows} rows: ${reason}`, now.toISOString()).run();
  } catch (err) {
    console.error(JSON.stringify({ lane: "mail-alerts", err: errText(err), step: "failed warning" }));
  }
}

// Fail closed (TCS-139): a knob out of range stops the pass before any claim.
// One error line and the sources row 'mail' warning (shown by /v1/status).
async function knobOutOfRange(db: D1Database, now: Date, knob: string, value: number, limit: number, msg: string): Promise<void> {
  console.error(JSON.stringify({ lane: "mail-alerts", alert: "knob_out_of_range", knob, value, limit }));
  try {
    await db.prepare(MAIL_WARNING_SQL).bind(msg, now.toISOString()).run();
  } catch (err) {
    console.error(JSON.stringify({ lane: "mail-alerts", err: errText(err), step: "knob warning" }));
  }
}

// The mail pass of one cron tick. The lists run in sequence on purpose: each
// list is its own claim, reserve and result writes, and the count is bounded
// by mail.alerts_lists_per_tick. A fault in one list is logged and the pass
// goes on with the next list. A provider 429/5xx stops the pass.
export async function sendAlertEmails(env: Env, now: Date = new Date(), deps: AlertDeps = {}): Promise<AlertSummary> {
  const db = env.DB;
  const sum: AlertSummary = { lists: 0, emails: 0, rows: 0, capped: 0, send_errors: 0 };
  const k = await readKnobs(db);
  // The alert cap must be below the total, or alert mail could take the
  // reserve of key-confirmation mail. Nothing is claimed or sent.
  if (k.caps.alertDay >= k.caps.day) {
    await knobOutOfRange(db, now, "mail.alerts_daily_cap", k.caps.alertDay, k.caps.day, `alert mail stopped: settings mail.alerts_daily_cap (${k.caps.alertDay}) must be below mail.daily_send_cap (${k.caps.day})`);
    return sum;
  }
  // The send timeout must end before the lease, or a slow send could outlive
  // its claim and another tick could send the same rows.
  const leaseMs = k.leaseSeconds * 1000;
  if (k.sendTimeoutMs >= leaseMs) {
    await knobOutOfRange(db, now, "mail.send_timeout_ms", k.sendTimeoutMs, leaseMs, `alert mail stopped: settings mail.send_timeout_ms (${k.sendTimeoutMs}) must be below mail.alerts_lease_seconds x 1000 (${leaseMs})`);
    return sum;
  }
  const { results } = await db.prepare(ALERT_LISTS_SQL).bind(now.toISOString(), k.listsPerTick).all<{ watchlist_id: string }>();
  if (results.length === 0) return sum;

  const dkim = providerSignsDkim(k.provider) ? null : resolveDkim(env.DKIM_PRIVATE_KEY, k.dkimDomain, k.dkimSelector);
  const mailer = deps.mailer !== undefined ? deps.mailer : getMailer(env, k.provider, dkim?.state === "signed" ? dkim.config : null, { timeoutMs: k.sendTimeoutMs });
  const unsubscribeKey = await loadUnsubscribeKey(env, "mail-alerts");
  if (!mailer || !unsubscribeKey) {
    // Nothing is claimed and nothing is sent: the rows wait 'pending'.
    console.error(JSON.stringify({ lane: "mail-alerts", alert: "mail_alerts_not_configured", mailer: Boolean(mailer), unsubscribe_key: Boolean(unsubscribeKey), lists: results.length }));
    return sum;
  }

  const wallStart = Date.now();
  const clock = deps.clock ?? (() => new Date(now.getTime() + (Date.now() - wallStart)));
  const sleep = deps.sleep ?? ((ms: number) => scheduler.wait(ms));
  const pass: PassCtx = { db, k, mailer, unsubscribeKey, clock, sleep, sum, pace: { sends: 0 } };
  for (const { watchlist_id } of results) {
    sum.lists += 1;
    try {
      if ((await mailList({ ...pass, now: clock() }, watchlist_id)) === "stop") break;
    } catch (err) {
      console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id, err: errText(err) }));
    }
  }
  console.log(JSON.stringify({ lane: "mail-alerts", ...sum }));
  return sum;
}
