import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { getSettingInt, getSettingIntList } from "../../src/lib/settings";
import { refundAlertSend } from "../../src/mail/alert-caps";
import { ALERT_CLAIM_SQL, reserveOrHold, sendAlertEmails } from "../../src/mail/alerts";
import { readFakeOutbox } from "../../src/mail/fake";
import { MailSendError, type Mailer } from "../../src/mail/send";
import { loadUnsubscribeKey, verifyUnsubscribeToken } from "../../src/mail/unsubscribe-token";
import { FALLBACK_BACKOFF_SECONDS } from "../../src/queue/run";
import { enqueueDependencyMatches } from "../../src/queue/dependency-match";
import { enqueueDeliveries, sweepDeliveries } from "../../src/queue/enqueue";
import { runQueue } from "../../src/queue/run";
import type { WatchlistFilter } from "../../src/watchlists/filter";
import { FakeFetch, FakeQueue, deliveriesOf, deliveryRow, envWith, fakeBatch, insertDelivery, uid } from "../queue/helpers.tcs-11";
import { alignMatchCursor, cron, seedAdvisory, seedKey as seedTokenKey, upload } from "../watch/helpers.tcs-37";

// TCS-126: email delivery of watch list alerts. Each test seeds its own key
// (unique email), its own list and its own advisories, so tests share no row.

const EMPTY: WatchlistFilter = { ecosystems: [], components: [], runtimes: {}, min_severity: null, exploited_only: false };

async function seedEmailKey(): Promise<{ id: string; email: string }> {
  const id = uid("key_tcs126");
  const email = `${id}@inbox.example.test`;
  const ts = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
    .bind(id, `hash-fixture-${id}`, email, ts, ts)
    .run();
  return { id, email };
}

async function seedEmailList(keyId: string, filter: Partial<WatchlistFilter> = {}, createdAt = new Date().toISOString()): Promise<string> {
  const id = uid("wl_tcs126");
  await env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
     VALUES (?, ?, 'tcs126', ?, 0, 'email', NULL, NULL, ?)`,
  )
    .bind(id, keyId, JSON.stringify({ ...EMPTY, ...filter }), createdAt)
    .run();
  return id;
}

async function listCursor(id: string): Promise<number> {
  const r = await env.DB.prepare("SELECT cursor FROM watchlists WHERE id = ?").bind(id).first<{ cursor: number }>();
  return r?.cursor ?? -1;
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("enqueue: email lists", () => {
  it("enqueue: a filter email list gets pending rows, its cursor moves, and the DELIVERIES queue gets 0 messages for it", async () => {
    const key = await seedEmailKey();
    const comp = uid("comp126");
    const list = await seedEmailList(key.id, { components: [comp] });
    const a1 = await seedAdvisory({ component: comp });
    const a2 = await seedAdvisory({ component: comp });
    const q = new FakeQueue();

    await enqueueDeliveries(envWith(q), new Date());

    const rows = await deliveriesOf(list);
    expect(rows.map((r) => [r.advisory_id, r.status])).toEqual([
      [a1.id, "pending"],
      [a2.id, "pending"],
    ]);
    expect(q.forList(list)).toHaveLength(0);
    expect(await listCursor(list)).toBe(a2.cursor);

    // A second run writes no new row (the deliveries key is the gate).
    await enqueueDeliveries(envWith(q), new Date());
    expect(await deliveriesOf(list)).toHaveLength(2);
    expect(q.forList(list)).toHaveLength(0);
  });

  it("enqueue: a webhook list that matches the same advisory still gets its queue message", async () => {
    const comp = uid("comp126");
    const key = await seedEmailKey();
    const emailList = await seedEmailList(key.id, { components: [comp] });
    const hookId = uid("wl_tcs126_hook");
    await env.DB.prepare(
      `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
       VALUES (?, ?, 'tcs126', ?, 0, 'webhook', ?, ?, ?)`,
    )
      .bind(hookId, key.id, JSON.stringify({ ...EMPTY, components: [comp] }), `https://hooks.example.test/${hookId}`, `whsec_fixture_${hookId}`, new Date().toISOString())
      .run();
    const adv = await seedAdvisory({ component: comp });
    const q = new FakeQueue();

    await enqueueDeliveries(envWith(q), new Date());

    expect(q.forList(hookId).map((m) => m.body.advisory_id)).toEqual([adv.id]);
    expect(q.forList(emailList)).toHaveLength(0);
    expect((await deliveriesOf(emailList)).map((r) => r.status)).toEqual(["pending"]);
  });

  it("enqueue: age rule unchanged: an advisory published 40 days before the email list was made gets a skipped row", async () => {
    const key = await seedEmailKey();
    const comp = uid("comp126");
    const created = new Date();
    const list = await seedEmailList(key.id, { components: [comp] }, created.toISOString());
    const old = new Date(created.getTime() - 40 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const adv = await seedAdvisory({ component: comp, publishedAt: old });
    const q = new FakeQueue();

    await enqueueDeliveries(envWith(q), new Date());

    expect((await deliveriesOf(list)).map((r) => [r.advisory_id, r.status])).toEqual([[adv.id, "skipped"]]);
    expect(q.forList(list)).toHaveLength(0);
  });

  it("enqueue: a lockfile email list gets its pending row with affected_json from the dependency match, and 0 queue messages", async () => {
    const key = await seedTokenKey();
    const list = await seedEmailList(key.id);
    const name = `fx126-dep-${uid("n").slice(2, 12).toLowerCase()}`;
    const res = await upload(key.token, list, [{ ecosystem: "npm", name, version: "1.0.0" }]);
    expect(res.status).toBe(200);
    await alignMatchCursor();
    const adv = await seedAdvisory({ component: name, affected: [{ introduced: "0", fixed: "1.0.1" }] });
    const q = new FakeQueue();

    await enqueueDependencyMatches(envWith(q), new Date());

    const row = await env.DB.prepare("SELECT status, affected_json FROM deliveries WHERE watchlist_id = ? AND advisory_id = ?")
      .bind(list, adv.id)
      .first<{ status: string; affected_json: string }>();
    expect(row?.status).toBe("pending");
    const affected = JSON.parse(row!.affected_json) as Array<{ dependency: { name: string; version: string }; fixed_in: string }>;
    expect(affected[0].dependency).toMatchObject({ name, version: "1.0.0" });
    expect(affected[0].fixed_in).toBe("1.0.1");
    expect(q.forList(list)).toHaveLength(0);
  });

  it("enqueue: the sweep never queues an email row, and the webhook consumer never claims one", async () => {
    const key = await seedEmailKey();
    const list = await seedEmailList(key.id);
    const adv = await seedAdvisory({ component: uid("comp126") });
    // Due long ago, so the sweep grace has passed.
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: "2026-01-01T00:00:00.000Z" });
    const q = new FakeQueue();

    await sweepDeliveries(envWith(q), new Date());
    expect(q.forList(list)).toHaveLength(0);

    const f = new FakeFetch([200]);
    await runQueue(fakeBatch([{ watchlist_id: list, advisory_id: adv.id }]), env as unknown as Env, {} as ExecutionContext, { fetch: f.fn, now: () => new Date() });
    expect(f.calls).toHaveLength(0);
    const row = await deliveryRow(list, adv.id);
    expect(row).toMatchObject({ status: "pending", attempt: 0, next_at: "2026-01-01T00:00:00.000Z" });
  });
});

// ---- T5: the two send_counters windows of alert mail ----

async function counter(windowKey: string): Promise<number | null> {
  const r = await env.DB.prepare("SELECT n FROM send_counters WHERE window_key = ?").bind(windowKey).first<{ n: number }>();
  return r?.n ?? null;
}

async function setCounter(windowKey: string, n: number): Promise<void> {
  await env.DB.prepare("INSERT INTO send_counters (window_key, n, created_at) VALUES (?, ?, ?) ON CONFLICT(window_key) DO UPDATE SET n = excluded.n")
    .bind(windowKey, n, new Date().toISOString())
    .run();
}

// Seeds a key, an email list and `count` due pending rows, then claims them
// with the real claim statement. Returns what the cap step needs.
async function claimedList(now: Date, count: number): Promise<{ keyId: string; list: string; ids: string[]; lease: string }> {
  const key = await seedEmailKey();
  const list = await seedEmailList(key.id);
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const adv = await seedAdvisory({ component: uid("comp126") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 60_000).toISOString() });
    ids.push(adv.id);
  }
  const lease = new Date(now.getTime() + 300_000).toISOString();
  const { results } = await env.DB.prepare(ALERT_CLAIM_SQL).bind(list, now.toISOString(), lease, 100).all<{ advisory_id: string }>();
  expect(results.map((r) => r.advisory_id).sort()).toEqual([...ids].sort());
  return { keyId: key.id, list, ids, lease };
}

async function rowsOf(list: string): Promise<Array<{ status: string; next_at: string; last_error: string | null; attempt: number }>> {
  const { results } = await env.DB.prepare("SELECT status, next_at, last_error, attempt FROM deliveries WHERE watchlist_id = ? ORDER BY cursor")
    .bind(list)
    .all<{ status: string; next_at: string; last_error: string | null; attempt: number }>();
  return results;
}

describe("cap: alert mail send caps", () => {
  it("cap: the 21st alert mail of a key in one UTC day is not sent: rows pending, last_error mail_cap_key, next_at the next UTC midnight, warn line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const keyCap = await getSettingInt(env.DB, "mail.alerts_per_key_per_day", -1);
    expect(keyCap).toBe(20); // the settings row of migration 0037, not the code fallback
    const c = await claimedList(now, 2);
    await setCounter(`alert:${c.keyId}:${day}`, 20);
    const dayBefore = await counter(`day:${day}`);

    const r = await reserveOrHold(env.DB, { keyId: c.keyId, watchlistId: c.list, advisoryIds: c.ids, lease: c.lease, caps: { key: keyCap, day: 1_000_000_000 }, now });

    expect(r).toEqual({ reserved: false, cap: "key" });
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
    expect(await rowsOf(c.list)).toEqual([
      { status: "pending", next_at: midnight, last_error: "mail_cap_key", attempt: 0 },
      { status: "pending", next_at: midnight, last_error: "mail_cap_key", attempt: 0 },
    ]);
    // Nothing reserved: neither window moved.
    expect(await counter(`alert:${c.keyId}:${day}`)).toBe(20);
    expect(await counter(`day:${day}`)).toBe(dayBefore ?? 0);
    const lines = warn.mock.calls.map((a) => JSON.parse(String(a[0])) as Record<string, unknown>);
    expect(lines).toContainEqual({ lane: "mail-alerts", warn: "alert_cap_hit", cap: "key", key_id: c.keyId, rows: 2 });
  });

  it("cap: the 20th alert mail of a key is reserved: both windows move by 1, rows stay claimed; a refund gives both slots back", async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const c = await claimedList(now, 1);
    await setCounter(`alert:${c.keyId}:${day}`, 19);
    const dayBefore = (await counter(`day:${day}`)) ?? 0;

    const r = await reserveOrHold(env.DB, { keyId: c.keyId, watchlistId: c.list, advisoryIds: c.ids, lease: c.lease, caps: { key: 20, day: 1_000_000_000 }, now });

    expect(r).toEqual({ reserved: true, windows: { key: `alert:${c.keyId}:${day}`, day: `day:${day}` } });
    expect(await counter(`alert:${c.keyId}:${day}`)).toBe(20);
    expect((await counter(`day:${day}`))! - dayBefore).toBeGreaterThanOrEqual(1);
    expect((await rowsOf(c.list)).map((x) => [x.status, x.next_at, x.last_error])).toEqual([["sending", c.lease, null]]);

    if (r.reserved) await refundAlertSend(env.DB, r.windows);
    expect(await counter(`alert:${c.keyId}:${day}`)).toBe(19);
  });

  it("cap: the day cap at mail.daily_send_cap refuses, holds the rows with mail_cap_day and writes the sources.mail warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // The day row is global: this test runs on its own unique future date.
    const year = 2300 + Math.floor(Math.random() * 600);
    const now = new Date(Date.UTC(year, Math.floor(Math.random() * 12), 1 + Math.floor(Math.random() * 28), 15, 30, 0));
    const day = now.toISOString().slice(0, 10);
    const dayCap = await getSettingInt(env.DB, "mail.daily_send_cap", -1);
    expect(dayCap).toBeGreaterThan(0);
    const c = await claimedList(now, 1);
    await setCounter(`day:${day}`, dayCap);

    const r = await reserveOrHold(env.DB, { keyId: c.keyId, watchlistId: c.list, advisoryIds: c.ids, lease: c.lease, caps: { key: 20, day: dayCap }, now });

    expect(r).toEqual({ reserved: false, cap: "day" });
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
    expect(await rowsOf(c.list)).toEqual([{ status: "pending", next_at: midnight, last_error: "mail_cap_day", attempt: 0 }]);
    // The key window did not move (both or none).
    expect(await counter(`alert:${c.keyId}:${day}`)).toBe(0);
    expect(await counter(`day:${day}`)).toBe(dayCap);
    const src = await env.DB.prepare("SELECT last_warning FROM sources WHERE id = 'mail'").first<{ last_warning: string | null }>();
    expect(src?.last_warning).toContain(`daily send cap hit on ${day}`);
    const errs = err.mock.calls.map((a) => JSON.parse(String(a[0])) as Record<string, unknown>);
    expect(errs).toContainEqual({ lane: "mail-alerts", alert: "daily_send_cap_hit", sent: dayCap, cap: dayCap });
    const warns = warn.mock.calls.map((a) => JSON.parse(String(a[0])) as Record<string, unknown>);
    expect(warns).toContainEqual({ lane: "mail-alerts", warn: "alert_cap_hit", cap: "day", key_id: c.keyId, rows: 1 });
  });

  it("cap: the hold touches only rows under this lease: a row another tick claimed again keeps its state", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const c = await claimedList(now, 2);
    const otherLease = new Date(now.getTime() + 999_000).toISOString();
    await env.DB.prepare("UPDATE deliveries SET next_at = ? WHERE watchlist_id = ? AND advisory_id = ?").bind(otherLease, c.list, c.ids[1]).run();
    await setCounter(`alert:${c.keyId}:${day}`, 20);

    await reserveOrHold(env.DB, { keyId: c.keyId, watchlistId: c.list, advisoryIds: c.ids, lease: c.lease, caps: { key: 20, day: 1_000_000_000 }, now });

    const rows = await env.DB.prepare("SELECT advisory_id, status, next_at, last_error FROM deliveries WHERE watchlist_id = ?")
      .bind(c.list)
      .all<{ advisory_id: string; status: string; next_at: string; last_error: string | null }>();
    const by = new Map(rows.results.map((x) => [x.advisory_id, x]));
    expect(by.get(c.ids[0])).toMatchObject({ status: "pending", last_error: "mail_cap_key" });
    expect(by.get(c.ids[1])).toMatchObject({ status: "sending", next_at: otherLease, last_error: null });
  });
});

// ---- T6: the send pass ----

const outbox = (to: string) => readFakeOutbox(env.CURSORS, to);

class FailingMailer implements Mailer {
  calls = 0;
  async send(): Promise<void> {
    this.calls += 1;
    throw new MailSendError(500, "test failure");
  }
}

async function keyEmail(keyId: string): Promise<string> {
  const r = await env.DB.prepare("SELECT email FROM api_keys WHERE id = ?").bind(keyId).first<{ email: string }>();
  return r!.email;
}

describe("send: sendAlertEmails", () => {
  it("one email: 3 matches of an email list in one tick go out as 1 mail to the key's email; rows delivered; a second tick sends 0", async () => {
    const key = await seedEmailKey();
    const other = await seedEmailKey();
    const comp = uid("comp126");
    const list = await seedEmailList(key.id, { components: [comp] });
    const advs = [await seedAdvisory({ component: comp, label: "medium" }), await seedAdvisory({ component: comp, label: "critical" }), await seedAdvisory({ component: comp })];
    await enqueueDeliveries(envWith(new FakeQueue()), new Date());
    expect(await outbox(key.email)).toHaveLength(0);

    await sendAlertEmails(env as unknown as Env, new Date());

    const mails = await outbox(key.email);
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(key.email);
    expect(mails[0].subject).toBe('Tocsin: 3 new advisories for "tcs126", worst: critical');
    for (const a of advs) expect(mails[0].text).toContain(`source: https://example.com/fixture/${a.id}`);
    expect(mails[0].text.match(/^\* /gm)).toHaveLength(3);
    expect(await outbox(other.email)).toHaveLength(0);
    // The unsubscribe link carries a token that verifies for this list only.
    const m = /\/v1\/unsubscribe\?list=([^&\s]+)&token=([^\s]+)/.exec(mails[0].text);
    expect(decodeURIComponent(m![1])).toBe(list);
    const uk = (await loadUnsubscribeKey(env as unknown as Env, "test"))!;
    expect(await verifyUnsubscribeToken(uk, list, decodeURIComponent(m![2]))).toBe(true);
    expect(await verifyUnsubscribeToken(uk, `${list}x`, decodeURIComponent(m![2]))).toBe(false);

    const rows = await env.DB.prepare("SELECT status, attempt, delivered_at, last_error FROM deliveries WHERE watchlist_id = ?").bind(list).all<Record<string, unknown>>();
    expect(rows.results).toHaveLength(3);
    for (const r of rows.results) expect(r).toMatchObject({ status: "delivered", attempt: 1, last_error: null });
    const wl = await env.DB.prepare("SELECT last_delivery_at FROM watchlists WHERE id = ?").bind(list).first<{ last_delivery_at: string | null }>();
    expect(wl?.last_delivery_at).not.toBeNull();

    // deliveries is the exactly-once gate: the next ticks send nothing.
    await enqueueDeliveries(envWith(new FakeQueue()), new Date());
    await sendAlertEmails(env as unknown as Env, new Date());
    await sendAlertEmails(env as unknown as Env, new Date(Date.now() + 3_600_000));
    expect(await outbox(key.email)).toHaveLength(1);
  });

  it("one email: a lockfile email list mail shows the user's version from affected_json", async () => {
    const key = await seedTokenKey();
    const list = await seedEmailList(key.id);
    const name = `fx126-dep-${uid("n").slice(2, 12).toLowerCase()}`;
    expect((await upload(key.token, list, [{ ecosystem: "npm", name, version: "1.0.0" }])).status).toBe(200);
    await alignMatchCursor();
    await seedAdvisory({ component: name, affected: [{ introduced: "0", fixed: "1.0.1" }] });
    await enqueueDependencyMatches(envWith(new FakeQueue()), new Date());

    await sendAlertEmails(env as unknown as Env, new Date());

    const mails = await outbox(await keyEmail(key.id));
    const alert = mails.filter((m) => m.subject.startsWith("Tocsin: 1 new advisory"));
    expect(alert).toHaveLength(1);
    expect(alert[0].text).toContain(`* npm/${name}`);
    expect(alert[0].text).toContain("your version: 1.0.0");
    expect(alert[0].text).toContain("fixed in: 1.0.1");
  });

  it("one email: through runCron (the production cron entry), a due email row is mailed", async () => {
    const key = await seedEmailKey();
    const comp = uid("comp126");
    const list = await seedEmailList(key.id, { components: [comp] });
    await seedAdvisory({ component: comp });

    await cron(new FakeQueue());

    expect(await outbox(key.email)).toHaveLength(1);
    expect((await deliveriesOf(list)).map((r) => r.status)).toEqual(["delivered"]);
  });

  it("one email: with no mailer nothing is claimed or sent; the rows wait pending and one alert line is logged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const key = await seedEmailKey();
    const list = await seedEmailList(key.id);
    const adv = await seedAdvisory({ component: uid("comp126") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: "2026-01-01T00:00:00.000Z" });

    await sendAlertEmails(env as unknown as Env, new Date(), { mailer: null });

    expect(await outbox(key.email)).toHaveLength(0);
    expect(await rowsOf(list)).toEqual([{ status: "pending", next_at: "2026-01-01T00:00:00.000Z", last_error: null, attempt: 0 }]);
    const lines = err.mock.calls.map((a) => JSON.parse(String(a[0])) as Record<string, unknown>);
    expect(lines.some((l) => l.alert === "mail_alerts_not_configured")).toBe(true);
  });

  it("retry: a failed send puts the rows back to pending at backoff[0], refunds the caps; the next due tick sends exactly 1 mail; a third tick sends 0", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const key = await seedEmailKey();
    const list = await seedEmailList(key.id);
    const adv = await seedAdvisory({ component: uid("comp126") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });
    const failing = new FailingMailer();

    await sendAlertEmails(env as unknown as Env, now, { mailer: failing });

    expect(failing.calls).toBeGreaterThanOrEqual(1);
    const retryAt = new Date(now.getTime() + backoff[0] * 1000).toISOString();
    expect(await rowsOf(list)).toEqual([{ status: "pending", next_at: retryAt, last_error: "mail_send", attempt: 1 }]);
    // The reserve was refunded: the mail did not go out.
    expect(await counter(`alert:${key.id}:${day}`)).toBe(0);
    expect(await outbox(key.email)).toHaveLength(0);

    // Not due yet: nothing is sent.
    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + 1000));
    expect(await outbox(key.email)).toHaveLength(0);

    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + (backoff[0] + 1) * 1000));
    expect(await outbox(key.email)).toHaveLength(1);
    expect((await rowsOf(list))[0]).toMatchObject({ status: "delivered", attempt: 2, last_error: null });
    expect(await counter(`alert:${key.id}:${day}`)).toBe(1);

    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + (backoff[0] + 120) * 1000));
    expect(await outbox(key.email)).toHaveLength(1);
  });

  it("retry: a row past the last backoff step becomes failed with mail_send and is never sent again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date();
    const key = await seedEmailKey();
    const list = await seedEmailList(key.id);
    const adv = await seedAdvisory({ component: uid("comp126") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, attempt: backoff.length, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });

    await sendAlertEmails(env as unknown as Env, now, { mailer: new FailingMailer() });

    expect(await rowsOf(list)).toEqual([{ status: "failed", next_at: now.toISOString(), last_error: "mail_send", attempt: backoff.length + 1 }]);
    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + 86_400_000));
    expect(await outbox(key.email)).toHaveLength(0);
  });

  it("webhook: a webhook list with a match gets 0 mails; its row reaches the DELIVERIES queue and stays pending", async () => {
    const key = await seedEmailKey();
    const comp = uid("comp126");
    const hookId = uid("wl_tcs126_hook");
    await env.DB.prepare(
      `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
       VALUES (?, ?, 'tcs126', ?, 0, 'webhook', ?, ?, ?)`,
    )
      .bind(hookId, key.id, JSON.stringify({ ...EMPTY, components: [comp] }), `https://hooks.example.test/${hookId}`, `whsec_fixture_${hookId}`, new Date().toISOString())
      .run();
    const adv = await seedAdvisory({ component: comp });
    const q = new FakeQueue();
    await enqueueDeliveries(envWith(q), new Date());

    await sendAlertEmails(env as unknown as Env, new Date(Date.now() + 3_600_000));

    expect(await outbox(key.email)).toHaveLength(0);
    expect(q.forList(hookId).map((m) => m.body.advisory_id)).toEqual([adv.id]);
    expect((await deliveriesOf(hookId)).map((r) => r.status)).toEqual(["pending"]);
  });

  it("cap: through sendAlertEmails, a key at its daily cap gets no mail and its rows wait with mail_cap_key", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const key = await seedEmailKey();
    const list = await seedEmailList(key.id);
    const adv = await seedAdvisory({ component: uid("comp126") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });
    await setCounter(`alert:${key.id}:${day}`, 20);

    await sendAlertEmails(env as unknown as Env, now);

    expect(await outbox(key.email)).toHaveLength(0);
    expect((await rowsOf(list))[0]).toMatchObject({ status: "pending", last_error: "mail_cap_key", attempt: 0 });
  });
});
