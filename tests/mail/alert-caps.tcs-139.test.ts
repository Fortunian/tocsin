import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { getSettingInt } from "../../src/lib/settings";
import { FALLBACK_ALERTS_DAILY_CAP, sendAlertEmails } from "../../src/mail/alerts";
import { readFakeOutbox } from "../../src/mail/fake";
import { mailboxOf } from "../../src/mail/mailbox";
import { refundAlertSend, reserveAlertSend } from "../../src/mail/send-caps";
import { sha256Hex } from "../../src/middleware/auth";
import { FALLBACK_DAILY_SEND_CAP } from "../../src/routes/keys";
import type { WatchlistFilter } from "../../src/watchlists/filter";
import { insertDelivery, uid } from "../queue/helpers.tcs-11";
import { call, nextIp } from "../routes/keys-helpers.tcs-8";
import { seedAdvisory } from "../watch/helpers.tcs-37";

// TCS-139 item 2: plus-aliases (`local+tag@domain`) of one mailbox count as
// one mailbox for the per-email caps. Production entry point: POST /v1/keys.

const SEEDS: Record<string, string> = {
  "keys.ip_sends_per_hour": "10",
  "keys.email_sends_per_hour": "3",
  "mail.daily_send_cap": "500",
  "mail.alerts_per_key_per_day": "20",
  // The seed value of migrations/0047 (TCS-139); also the code fallback.
  "mail.alerts_daily_cap": "400",
};

async function setSetting(key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(SEEDS)) await setSetting(k, v);
});

describe("TCS-139 plus-alias mailbox", () => {
  it("plus-alias: mailboxOf maps aliases of one mailbox to one value", () => {
    expect(mailboxOf("a+1@x.test")).toBe("a@x.test");
    expect(mailboxOf("a+2@x.test")).toBe("a@x.test");
    expect(mailboxOf("  A+Tag@X.Test ")).toBe("a@x.test");
    expect(mailboxOf("a+1+2@x.test")).toBe("a@x.test");
    expect(mailboxOf("a@x.test")).toBe("a@x.test");
    // Negatives: different mailboxes stay different; a plus in the domain is kept;
    // an empty local part before the plus stays as is; no Gmail dot rule.
    expect(mailboxOf("b@x.test")).not.toBe(mailboxOf("a@x.test"));
    expect(mailboxOf("a@x+1.test")).toBe("a@x+1.test");
    expect(mailboxOf("+tag@x.test")).toBe("+tag@x.test");
    expect(mailboxOf("a.b@x.test")).toBe("a.b@x.test");
  });

  it("plus-alias: POST /v1/keys for a+1@ then a+2@ shares one per-email cap (429 on the alias)", async () => {
    // Own UTC hour, so the hour windows are this test's own.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2042, 2, 3, 7, 0, 5));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setSetting("keys.email_sends_per_hour", "1");
    await setSetting("keys.ip_sends_per_hour", "1000");
    const local = `pa${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const first = `${local}+1@example.test`;
    const alias = `${local}+2@example.test`;
    const other = `${local}x+1@example.test`;
    expect((await call("POST", "/v1/keys", { ip: nextIp(), body: { email: first } })).status).toBe(202);
    const res = await call("POST", "/v1/keys", { ip: nextIp(), body: { email: alias } });
    expect(res.status).toBe(429);
    expect(await readFakeOutbox(env.CURSORS, alias)).toHaveLength(0);
    // Another mailbox is not held by this cap.
    expect((await call("POST", "/v1/keys", { ip: nextIp(), body: { email: other } })).status).toBe(202);
    // The stored address is the one the user typed (the alias is not rewritten).
    expect(await readFakeOutbox(env.CURSORS, first)).toHaveLength(1);
  });
});

// ---- T3: alert caps (item 2) ----
// Each test uses its own UTC day (far in the future), so the alertday:<day>
// and day:<day> windows are this test's own. Every list a test makes is paused
// after the test, so no row of one test is mailed by the pass of another.

const EMPTY: WatchlistFilter = { ecosystems: [], components: [], runtimes: {}, min_severity: null, exploited_only: false };
const madeLists: string[] = [];

async function seedEmailKey(email?: string): Promise<{ id: string; email: string }> {
  const id = uid("key_tcs139");
  const addr = email ?? `${id}@inbox.example.test`;
  const ts = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
    .bind(id, `hash-fixture-${id}`, addr, ts, ts)
    .run();
  return { id, email: addr };
}

// One email list of the key with one due pending row.
async function seedDueList(keyId: string, now: Date): Promise<string> {
  const id = uid("wl_tcs139");
  await env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
     VALUES (?, ?, 'tcs139', ?, 0, 'email', NULL, NULL, ?)`,
  )
    .bind(id, keyId, JSON.stringify(EMPTY), new Date().toISOString())
    .run();
  madeLists.push(id);
  const adv = await seedAdvisory({ component: uid("comp139") });
  await insertDelivery({ watchlist_id: id, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });
  return id;
}

async function rowOf(list: string): Promise<{ status: string; last_error: string | null; attempt: number }> {
  const r = await env.DB.prepare("SELECT status, last_error, attempt FROM deliveries WHERE watchlist_id = ?").bind(list).first<{ status: string; last_error: string | null; attempt: number }>();
  return r!;
}

async function counter(windowKey: string): Promise<number> {
  const r = await env.DB.prepare("SELECT n FROM send_counters WHERE window_key = ?").bind(windowKey).first<{ n: number }>();
  return r?.n ?? 0;
}

async function setCounter(windowKey: string, n: number): Promise<void> {
  await env.DB.prepare("INSERT INTO send_counters (window_key, n, created_at) VALUES (?, ?, ?) ON CONFLICT(window_key) DO UPDATE SET n = excluded.n")
    .bind(windowKey, n, new Date().toISOString())
    .run();
}

async function mailWarning(): Promise<string | null> {
  const r = await env.DB.prepare("SELECT last_warning FROM sources WHERE id = 'mail'").first<{ last_warning: string | null }>();
  return r?.last_warning ?? null;
}

afterEach(async () => {
  const ts = new Date().toISOString();
  for (const id of madeLists.splice(0)) await env.DB.prepare("UPDATE watchlists SET paused_at = ? WHERE id = ?").bind(ts, id).run();
});

describe("TCS-139 alert caps", () => {
  it("alert window at cap, key-confirm mail still sends: alerts held mail_cap_alerts_day, POST /v1/keys answers 202", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const now = new Date(Date.UTC(2043, 4, 6, 8, 0, 0));
    const day = now.toISOString().slice(0, 10);
    // 400 alert mails went out today: the alert cap is full; the total (500) is not.
    await setCounter(`alertday:${day}`, 400);
    await setCounter(`day:${day}`, 400);
    const key = await seedEmailKey();
    const list = await seedDueList(key.id, now);

    await sendAlertEmails(env as unknown as Env, now);

    expect(await readFakeOutbox(env.CURSORS, key.email)).toHaveLength(0);
    expect(await rowOf(list)).toEqual({ status: "pending", last_error: "mail_cap_alerts_day", attempt: 0 });
    expect(await counter(`day:${day}`)).toBe(400);
    expect(await mailWarning()).toContain(`alert mail cap hit on ${day}`);

    // Key-confirmation mail keeps its reserve in the same day window.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now.getTime() + 60_000);
    const fresh = `kc${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}@example.test`;
    expect((await call("POST", "/v1/keys", { ip: nextIp(), body: { email: fresh } })).status).toBe(202);
    expect(await readFakeOutbox(env.CURSORS, fresh)).toHaveLength(1);
    expect(await counter(`day:${day}`)).toBe(401);
  });

  it("alert sends stop at the mail.alerts_daily_cap row: the first list mails, the second is held", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await setSetting("mail.alerts_daily_cap", "1");
    const now = new Date(Date.UTC(2043, 4, 9, 8, 0, 0));
    const day = now.toISOString().slice(0, 10);
    const k1 = await seedEmailKey();
    const k2 = await seedEmailKey();
    const l1 = await seedDueList(k1.id, now);
    const l2 = await seedDueList(k2.id, now);

    await sendAlertEmails(env as unknown as Env, now);

    const sent = [(await readFakeOutbox(env.CURSORS, k1.email)).length, (await readFakeOutbox(env.CURSORS, k2.email)).length];
    expect(sent.sort()).toEqual([0, 1]);
    const states = [await rowOf(l1), await rowOf(l2)].map((r) => `${r.status}:${r.last_error}`).sort();
    expect(states).toEqual(["delivered:null", "pending:mail_cap_alerts_day"]);
    expect(await counter(`alertday:${day}`)).toBe(1);
    expect(await counter(`day:${day}`)).toBe(1);
  });

  it("seeded alerts cap below daily cap: the alert cap (400) leaves a reserve under the total (500)", async () => {
    expect(FALLBACK_ALERTS_DAILY_CAP).toBe(400);
    expect(FALLBACK_ALERTS_DAILY_CAP).toBeLessThan(FALLBACK_DAILY_SEND_CAP);
    const alerts = await getSettingInt(env.DB, "mail.alerts_daily_cap", FALLBACK_ALERTS_DAILY_CAP);
    const total = await getSettingInt(env.DB, "mail.daily_send_cap", FALLBACK_DAILY_SEND_CAP);
    expect(alerts).toBe(400);
    expect(total).toBe(500);
  });

  it("a+1 and a+2 share one per-mailbox alert cap: the first list mails, the second is held mail_cap_mailbox", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await setSetting("mail.alerts_per_key_per_day", "1");
    const now = new Date(Date.UTC(2043, 4, 12, 8, 0, 0));
    const day = now.toISOString().slice(0, 10);
    const local = `mb${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const a1 = await seedEmailKey(`${local}+1@example.test`);
    const a2 = await seedEmailKey(`${local}+2@example.test`);
    const other = await seedEmailKey(`${local}x+1@example.test`);
    const l1 = await seedDueList(a1.id, now);
    const l2 = await seedDueList(a2.id, now);
    const l3 = await seedDueList(other.id, now);

    await sendAlertEmails(env as unknown as Env, now);

    const sent = (await readFakeOutbox(env.CURSORS, a1.email)).length + (await readFakeOutbox(env.CURSORS, a2.email)).length;
    expect(sent).toBe(1);
    const states = [await rowOf(l1), await rowOf(l2)].map((r) => `${r.status}:${r.last_error}`).sort();
    expect(states).toEqual(["delivered:null", "pending:mail_cap_mailbox"]);
    // Another mailbox is not held by this cap.
    expect(await readFakeOutbox(env.CURSORS, other.email)).toHaveLength(1);
    expect((await rowOf(l3)).status).toBe("delivered");
    // The window key holds a hash of the mailbox, never the address.
    expect(await counter(`alertbox:${await sha256Hex(`${local}@example.test`)}:${day}`)).toBe(1);
    const { results } = await env.DB.prepare("SELECT window_key FROM send_counters WHERE window_key LIKE ?").bind(`%${local}%`).all();
    expect(results).toHaveLength(0);
  });

  it("knob out of range: mail.alerts_daily_cap not below mail.daily_send_cap sends nothing and writes a warning", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await setSetting("mail.alerts_daily_cap", "500");
    const now = new Date(Date.UTC(2043, 4, 15, 8, 0, 0));
    const day = now.toISOString().slice(0, 10);
    const key = await seedEmailKey();
    const list = await seedDueList(key.id, now);

    const sum = await sendAlertEmails(env as unknown as Env, now);

    expect(sum.emails).toBe(0);
    expect(await readFakeOutbox(env.CURSORS, key.email)).toHaveLength(0);
    expect(await rowOf(list)).toEqual({ status: "pending", last_error: null, attempt: 0 });
    expect(await counter(`day:${day}`)).toBe(0);
    const lines = err.mock.calls.map((a) => JSON.parse(String(a[0])) as Record<string, unknown>);
    expect(lines.filter((l) => l.alert === "knob_out_of_range")).toHaveLength(1);
    expect(await mailWarning()).toContain("mail.alerts_daily_cap");
  });

  it("reserve: the three alert windows move together or not at all; 10 parallel reserves on a cap of 3 give 3", async () => {
    const tag = uid("cap139");
    const w = { box: `alertbox:${tag}:d`, alertDay: `alertday:${tag}`, day: `day:${tag}` };
    const nowIso = "2043-05-18T10:00:00.000Z";
    expect(await reserveAlertSend(env.DB, w, { box: 20, alertDay: 100, day: 200 }, nowIso)).toEqual({ reserved: true });
    expect([await counter(w.box), await counter(w.alertDay), await counter(w.day)]).toEqual([1, 1, 1]);
    await refundAlertSend(env.DB, w);
    expect([await counter(w.box), await counter(w.alertDay), await counter(w.day)]).toEqual([0, 0, 0]);

    await setCounter(w.alertDay, 5);
    expect(await reserveAlertSend(env.DB, w, { box: 20, alertDay: 5, day: 200 }, nowIso)).toEqual({ reserved: false, cap: "alerts_day" });
    expect([await counter(w.box), await counter(w.day)]).toEqual([0, 0]);
    await setCounter(w.alertDay, 0);
    await setCounter(w.day, 7);
    expect(await reserveAlertSend(env.DB, w, { box: 20, alertDay: 100, day: 7 }, nowIso)).toEqual({ reserved: false, cap: "day" });
    expect([await counter(w.box), await counter(w.alertDay)]).toEqual([0, 0]);
    await setCounter(w.day, 0);

    const rs = await Promise.all(Array.from({ length: 10 }, () => reserveAlertSend(env.DB, w, { box: 3, alertDay: 100, day: 200 }, nowIso)));
    expect(rs.filter((r) => r.reserved)).toHaveLength(3);
    expect(rs.filter((r) => !r.reserved)).toEqual(Array.from({ length: 7 }, () => ({ reserved: false, cap: "mailbox" })));
    expect([await counter(w.box), await counter(w.alertDay), await counter(w.day)]).toEqual([3, 3, 3]);
  });
});
