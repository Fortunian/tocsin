// TCS-126: the send caps of alert mail as one atomic reserve in D1.
// Two windows in send_counters: 'alert:<key_id>:<YYYY-MM-DD>' (per API key per
// UTC day, settings.mail.alerts_per_key_per_day) and 'day:<YYYY-MM-DD>' (the
// same global day row POST /v1/keys uses, settings.mail.daily_send_cap, so key
// sign-up mail and alert mail share one day total). Both rows move by 1 in one
// D1 batch (one transaction), or none. Same pattern as src/mail/send-caps.ts.

export interface AlertWindows {
  key: string;
  day: string;
}

export interface AlertCaps {
  key: number;
  day: number;
}

export type AlertReserveResult =
  | { reserved: true }
  | { reserved: false; cap: "key" | "day"; keySent: number; daySent: number };

// The two windows of one key for the UTC day of `now`.
export function alertWindows(keyId: string, now: Date): AlertWindows {
  const day = now.toISOString().slice(0, 10);
  return { key: `alert:${keyId}:${day}`, day: `day:${day}` };
}

// ?1 key window, ?2 day window, ?3 now ISO. Primary key conflict target.
export const ALERT_RESERVE_INSERT_SQL =
  "INSERT INTO send_counters (window_key, n, created_at) VALUES (?1, 0, ?3), (?2, 0, ?3) ON CONFLICT(window_key) DO NOTHING";
// ?1, ?2 as above, ?4 key cap, ?5 day cap. Both rows move, or none: the
// uncorrelated count of full rows is taken once, before the update.
export const ALERT_RESERVE_UPDATE_SQL = `WITH over AS MATERIALIZED (
  SELECT COUNT(*) AS c FROM send_counters
  WHERE (window_key = ?1 AND n >= ?4) OR (window_key = ?2 AND n >= ?5))
UPDATE send_counters SET n = n + 1
WHERE window_key IN (?1, ?2) AND (SELECT c FROM over) = 0
RETURNING window_key, n`;
export const ALERT_SNAPSHOT_SQL = "SELECT window_key, n FROM send_counters WHERE window_key IN (?1, ?2)";
export const ALERT_REFUND_SQL = "UPDATE send_counters SET n = n - 1 WHERE window_key IN (?1, ?2) AND n > 0";

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

// Takes one slot in both windows, or none. A cap of 0 refuses every send.
// When both windows are full the refusal names the day cap: it is the one
// that also stops key sign-up mail, so it carries the global warning.
export async function reserveAlertSend(db: D1Database, w: AlertWindows, caps: AlertCaps, nowIso: string): Promise<AlertReserveResult> {
  const [, upd, snap] = await db.batch<{ window_key: string; n: number }>([
    db.prepare(ALERT_RESERVE_INSERT_SQL).bind(w.key, w.day, nowIso),
    db.prepare(ALERT_RESERVE_UPDATE_SQL).bind(w.key, w.day, nowIso, caps.key, caps.day),
    db.prepare(ALERT_SNAPSHOT_SQL).bind(w.key, w.day),
  ]);
  const moved = upd.results.length;
  if (moved === 2) return { reserved: true };
  if (moved > 0) {
    // Not reachable by design: the update moves both rows or none.
    console.error(JSON.stringify({ lane: "mail-alerts", err: "partial reserve", moved }));
    await refundAlertSend(db, w);
  }
  const n = new Map(snap.results.map((r) => [r.window_key, r.n]));
  const keySent = n.get(w.key) ?? 0;
  const daySent = n.get(w.day) ?? 0;
  return { reserved: false, cap: daySent >= caps.day ? "day" : "key", keySent, daySent };
}

// Gives both slots back after a mail that did not go out. A fault is logged,
// not raised: the count stays, an over-count on the safe side of a cap.
export async function refundAlertSend(db: D1Database, w: AlertWindows): Promise<void> {
  try {
    await db.prepare(ALERT_REFUND_SQL).bind(w.key, w.day).run();
  } catch (err) {
    console.error(JSON.stringify({ lane: "mail-alerts", err: errText(err), step: "refund" }));
  }
}
