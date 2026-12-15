// TCS-126: email delivery of watch list alerts. One plain-text mail per email
// list per cron tick, to the confirmed email of the key that owns the list.
// sendAlertEmails runs in the ingest cron after the sweep (src/cron/run.ts).
// deliveries stays the exactly-once gate: claim (lease) -> reserve the caps ->
// send through the seam (getMailer) -> mark delivered. 'delivered' is written
// only after the send resolved. A failed send refunds the caps and retries the
// rows with webhooks.backoff_seconds.

import type { AffectedItem } from "../check/run";
import type { Env } from "../env";
import { getSettingInt, getSettingIntList } from "../lib/settings";
import { getSettingText } from "../lib/settings-text";
import { FALLBACK_BACKOFF_SECONDS } from "../queue/run";
import { FALLBACK_DAILY_SEND_CAP, FALLBACK_DKIM_DOMAIN, FALLBACK_DKIM_SELECTOR, FALLBACK_FROM_ADDRESS, FALLBACK_MAIL_PROVIDER } from "../routes/keys";
import type { Advisory } from "../schema/advisory";
import type { WatchlistFilter } from "../watchlists/filter";
import { type AlertCaps, type AlertWindows, refundAlertSend, reserveAlertSend } from "./send-caps";
import { type AlertItem, renderAlertEmail } from "./alert-text";
import { MAIL_WARNING_SQL, resolveDkim } from "./dkim";
import { type Mailer, getMailer, providerSignsDkim } from "./send";
import { loadUnsubscribeKey, unsubscribeToken } from "./unsubscribe-token";

// Code fallbacks only. The live values are settings rows (migrations/0037_email_delivery.sql).
// settings.mail.alerts_per_key_per_day: most alert mails per API key per UTC day.
export const FALLBACK_ALERTS_PER_KEY_PER_DAY = 20;
// settings.mail.alerts_lists_per_tick: most email lists one cron tick mails.
export const FALLBACK_ALERTS_LISTS_PER_TICK = 200;
// settings.mail.alerts_max_items: most advisories in one alert mail.
export const FALLBACK_ALERTS_MAX_ITEMS = 100;
// settings.mail.alerts_lease_seconds: how long a claimed (sending) row is held.
export const FALLBACK_ALERTS_LEASE_SECONDS = 300;
// settings.mail.unsubscribe_base_url: origin of the unsubscribe link in the mail.
export const FALLBACK_UNSUBSCRIBE_BASE_URL = "https://tocsin.sh";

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
export const ALERT_CLAIM_SQL = `UPDATE deliveries SET status = 'sending', next_at = ?3
WHERE watchlist_id = ?1 AND advisory_id IN (
  SELECT advisory_id FROM deliveries
  WHERE watchlist_id = ?1 AND status IN ('pending', 'sending') AND next_at <= ?2
  ORDER BY status, next_at LIMIT ?4)
  AND EXISTS (SELECT 1 FROM watchlists w WHERE w.id = ?1 AND w.delivery = 'email' AND w.paused_at IS NULL)
RETURNING advisory_id, attempt, affected_json`;

// Puts the claimed rows of one list back to 'pending' after a refused cap
// reserve: next_at = the next UTC midnight, last_error names the cap, attempt
// unchanged. Guarded by the lease, so a row another tick claimed is not touched.
// ?1 next_at, ?2 last_error, ?3 watchlist_id, ?4 lease end ISO, ?5 JSON array of advisory ids.
export const ALERT_HOLD_SQL = `UPDATE deliveries SET status = 'pending', next_at = ?1, last_error = ?2
WHERE watchlist_id = ?3 AND status = 'sending' AND next_at = ?4
  AND advisory_id IN (SELECT value FROM json_each(?5))`;

// The two send_counters windows of one alert mail of this key on this UTC day.
export function alertWindows(keyId: string, now: Date): AlertWindows {
  const day = now.toISOString().slice(0, 10);
  return { key: `alert:${keyId}:${day}`, day: `day:${day}` };
}

// The first instant of the next UTC day, as an ISO string.
export function nextUtcMidnight(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

export interface CapStep {
  keyId: string;
  watchlistId: string;
  advisoryIds: string[];
  lease: string;
  caps: AlertCaps;
  now: Date;
}

export type CapStepResult = { reserved: true; windows: AlertWindows } | { reserved: false; cap: "key" | "day" };

// Dedup before spend: reserve the two send_counters windows before the
// metered send. Refused: the claimed rows wait for the next UTC day, one warn
// line is logged, and for the day cap the sources row 'mail' gets the warning
// and one alert line. Nothing is sent on a refusal.
export async function reserveOrHold(db: D1Database, s: CapStep): Promise<CapStepResult> {
  const windows = alertWindows(s.keyId, s.now);
  const nowIso = s.now.toISOString();
  const r = await reserveAlertSend(db, windows, s.caps, nowIso);
  if (r.reserved) return { reserved: true, windows };

  const cap: "key" | "day" = r.keyFull ? "key" : "day";
  const lastError = cap === "key" ? "mail_cap_key" : "mail_cap_day";
  await db.prepare(ALERT_HOLD_SQL).bind(nextUtcMidnight(s.now), lastError, s.watchlistId, s.lease, JSON.stringify(s.advisoryIds)).run();
  console.warn(JSON.stringify({ lane: "mail-alerts", warn: "alert_cap_hit", cap, key_id: s.keyId, rows: s.advisoryIds.length }));
  if (cap === "day") {
    const day = nowIso.slice(0, 10);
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
// A sent mail: the list shows when it last got one. An email list has no HTTP code.
export const ALERT_LIST_DELIVERED_SQL = "UPDATE watchlists SET last_delivery_at = ?1, last_delivery_code = NULL WHERE id = ?2";

export interface AlertDeps {
  // Test seam: a mailer to use in place of getMailer(). The PR suite passes a
  // failing one; production passes nothing.
  mailer?: Mailer | null;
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
}

async function readKnobs(db: D1Database): Promise<Knobs> {
  const [provider, from, dayCap, keyCap, listsPerTick, maxItems, leaseSeconds, baseUrl, backoff, dkimDomain, dkimSelector] = await Promise.all([
    getSettingText(db, "mail.provider", FALLBACK_MAIL_PROVIDER),
    getSettingText(db, "mail.from_address", FALLBACK_FROM_ADDRESS),
    getSettingInt(db, "mail.daily_send_cap", FALLBACK_DAILY_SEND_CAP),
    getSettingInt(db, "mail.alerts_per_key_per_day", FALLBACK_ALERTS_PER_KEY_PER_DAY),
    getSettingInt(db, "mail.alerts_lists_per_tick", FALLBACK_ALERTS_LISTS_PER_TICK),
    getSettingInt(db, "mail.alerts_max_items", FALLBACK_ALERTS_MAX_ITEMS),
    getSettingInt(db, "mail.alerts_lease_seconds", FALLBACK_ALERTS_LEASE_SECONDS),
    getSettingText(db, "mail.unsubscribe_base_url", FALLBACK_UNSUBSCRIBE_BASE_URL),
    getSettingIntList(db, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS),
    getSettingText(db, "mail.dkim_domain", FALLBACK_DKIM_DOMAIN),
    getSettingText(db, "mail.dkim_selector", FALLBACK_DKIM_SELECTOR),
  ]);
  return { provider, from, caps: { key: keyCap, day: dayCap }, listsPerTick, maxItems, leaseSeconds, baseUrl, backoff, dkimDomain, dkimSelector };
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
}

interface ListCtx {
  db: D1Database;
  k: Knobs;
  mailer: Mailer;
  unsubscribeKey: CryptoKey;
  now: Date;
  sum: AlertSummary;
}

// One list: claim and load, reserve, render, send, write the result.
async function mailList(c: ListCtx, watchlistId: string): Promise<void> {
  const nowIso = c.now.toISOString();
  const lease = new Date(c.now.getTime() + c.k.leaseSeconds * 1000).toISOString();
  const [claim, load] = await c.db.batch([
    c.db.prepare(ALERT_CLAIM_SQL).bind(watchlistId, nowIso, lease, c.k.maxItems),
    c.db.prepare(ALERT_LOAD_SQL).bind(watchlistId),
  ]);
  const rows = claim.results as unknown as ClaimedRow[];
  if (rows.length === 0) return;
  const ids = rows.map((r) => r.advisory_id);
  const idsJson = JSON.stringify(ids);
  c.sum.rows += rows.length;
  const list = (load.results as unknown as Array<{ name: string; filter_json: string; key_id: string; email: string | null }>)[0];

  // No recipient: the key or the list is gone, or the list left email mode. Nothing is sent.
  if (!list?.email) {
    await c.db.prepare(ALERT_FAILED_SQL).bind(nowIso, watchlistId, lease, idsJson, "no_recipient", -1).run();
    console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id: watchlistId, err: "no_recipient", rows: rows.length }));
    return;
  }

  const cap = await reserveOrHold(c.db, { keyId: list.key_id, watchlistId, advisoryIds: ids, lease, caps: c.k.caps, now: c.now });
  if (!cap.reserved) {
    c.sum.capped += 1;
    return;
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
    await c.db.prepare(ALERT_FAILED_SQL).bind(nowIso, watchlistId, lease, JSON.stringify(missing), "advisory_missing", -1).run();
  }
  const sendIds = ids.filter((id) => docs.has(id));
  if (items.length === 0) {
    await refundAlertSend(c.db, cap.windows);
    return;
  }

  const mail = renderAlertEmail({
    list: { id: watchlistId, name: list.name, filter: JSON.parse(list.filter_json) as WatchlistFilter },
    items,
    baseUrl: c.k.baseUrl,
    unsubscribeToken: await unsubscribeToken(c.unsubscribeKey, watchlistId),
  });

  try {
    await c.mailer.send({ to: list.email, from: c.k.from, subject: mail.subject, text: mail.text });
  } catch (err) {
    // The mail did not go out: give the cap slots back, retry each row at its next backoff step.
    c.sum.send_errors += 1;
    await refundAlertSend(c.db, cap.windows);
    await c.db.batch(retryStatements(c, watchlistId, lease, rows.filter((r) => docs.has(r.advisory_id))));
    console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id: watchlistId, err: `mail_send: ${errText(err)}`, rows: sendIds.length }));
    return;
  }

  // Sent. Only now is a row 'delivered'. A fault in this write leaves the rows
  // 'sending'; the lease ends and a later tick mails them again (at least once).
  const done = c.now.toISOString();
  await c.db.batch([
    c.db.prepare(ALERT_DELIVERED_SQL).bind(done, watchlistId, lease, JSON.stringify(sendIds)),
    c.db.prepare(ALERT_LIST_DELIVERED_SQL).bind(done, watchlistId),
  ]);
  c.sum.emails += 1;
}

// One statement per distinct attempt value: a row with attempts left goes back
// to 'pending' at backoff[attempt]; a row past the last step is 'failed'.
function retryStatements(c: ListCtx, watchlistId: string, lease: string, rows: ClaimedRow[]): D1PreparedStatement[] {
  const nowIso = c.now.toISOString();
  const byAttempt = new Map<number, string[]>();
  for (const r of rows) byAttempt.set(r.attempt, [...(byAttempt.get(r.attempt) ?? []), r.advisory_id]);
  return [...byAttempt].map(([attempt, ids]) => {
    const json = JSON.stringify(ids);
    if (attempt + 1 > c.k.backoff.length) return c.db.prepare(ALERT_FAILED_SQL).bind(nowIso, watchlistId, lease, json, "mail_send", attempt);
    const nextAt = new Date(c.now.getTime() + c.k.backoff[attempt] * 1000).toISOString();
    return c.db.prepare(ALERT_RETRY_SQL).bind(nextAt, watchlistId, lease, json, attempt);
  });
}

// The mail pass of one cron tick. The lists run in sequence on purpose: each
// list is its own claim, reserve and result writes, and the count is bounded
// by mail.alerts_lists_per_tick. A fault in one list is
// logged and the pass goes on with the next list.
export async function sendAlertEmails(env: Env, now: Date = new Date(), deps: AlertDeps = {}): Promise<AlertSummary> {
  const db = env.DB;
  const sum: AlertSummary = { lists: 0, emails: 0, rows: 0, capped: 0, send_errors: 0 };
  const k = await readKnobs(db);
  const { results } = await db.prepare(ALERT_LISTS_SQL).bind(now.toISOString(), k.listsPerTick).all<{ watchlist_id: string }>();
  if (results.length === 0) return sum;

  const dkim = providerSignsDkim(k.provider) ? null : resolveDkim(env.DKIM_PRIVATE_KEY, k.dkimDomain, k.dkimSelector);
  const mailer = deps.mailer !== undefined ? deps.mailer : getMailer(env, k.provider, dkim?.state === "signed" ? dkim.config : null);
  const unsubscribeKey = await loadUnsubscribeKey(env, "mail-alerts");
  if (!mailer || !unsubscribeKey) {
    // Nothing is claimed and nothing is sent: the rows wait 'pending'.
    console.error(JSON.stringify({ lane: "mail-alerts", alert: "mail_alerts_not_configured", mailer: Boolean(mailer), unsubscribe_key: Boolean(unsubscribeKey), lists: results.length }));
    return sum;
  }

  const c: ListCtx = { db, k, mailer, unsubscribeKey, now, sum };
  for (const { watchlist_id } of results) {
    sum.lists += 1;
    try {
      await mailList(c, watchlist_id);
    } catch (err) {
      console.error(JSON.stringify({ lane: "mail-alerts", watchlist_id, err: errText(err) }));
    }
  }
  console.log(JSON.stringify({ lane: "mail-alerts", ...sum }));
  return sum;
}
