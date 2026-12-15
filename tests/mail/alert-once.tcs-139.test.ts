import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { getSettingInt, getSettingIntList } from "../../src/lib/settings";
import { ALERT_CLAIM_SQL, ALERT_DELIVERED_SQL, ALERT_GROUP_CLAIM_SQL, FALLBACK_ALERTS_LEASE_SECONDS, sendAlertEmails } from "../../src/mail/alerts";
import { FakeMailer, readFakeOutbox } from "../../src/mail/fake";
import { mailboxOf } from "../../src/mail/mailbox";
import { MailSendError, type MailMessage, type Mailer } from "../../src/mail/send";
import { sha256Hex } from "../../src/middleware/auth";
import { FALLBACK_BACKOFF_SECONDS } from "../../src/queue/run";
import type { WatchlistFilter } from "../../src/watchlists/filter";
import { insertDelivery, uid } from "../queue/helpers.tcs-11";
import { seedAdvisory } from "../watch/helpers.tcs-37";

// TCS-139 item 3 and item 5: exactly-once alert send. Production entry point:
// sendAlertEmails (the ingest cron's mail pass) with the env fake mailer, or a
// test mailer through the deps.mailer seam. Each test uses its own UTC day far
// in the future, so the send_counters windows are its own, and pauses every
// list it made afterwards, so no row of one test is mailed by another's pass.

const EMPTY: WatchlistFilter = { ecosystems: [], components: [], runtimes: {}, min_severity: null, exploited_only: false };
const madeLists: string[] = [];

async function setSetting(key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

async function seedEmailKey(): Promise<{ id: string; email: string }> {
  const id = uid("key_once139");
  const email = `${id}@inbox.example.test`;
  const ts = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
    .bind(id, `hash-fixture-${id}`, email, ts, ts)
    .run();
  return { id, email };
}

// One email list of the key with `n` due pending rows. Returns the list id and the advisory ids.
async function seedDueList(keyId: string, now: Date, n = 1): Promise<{ list: string; ids: string[] }> {
  const list = uid("wl_once139");
  await env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
     VALUES (?, ?, 'once139', ?, 0, 'email', NULL, NULL, ?)`,
  )
    .bind(list, keyId, JSON.stringify(EMPTY), new Date().toISOString())
    .run();
  madeLists.push(list);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const adv = await seedAdvisory({ component: uid("comp139") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });
    ids.push(adv.id);
  }
  return { list, ids };
}

interface Row {
  advisory_id: string;
  status: string;
  next_at: string;
  last_error: string | null;
  attempt: number;
  send_key: string | null;
}

async function rowsOf(list: string): Promise<Row[]> {
  const { results } = await env.DB.prepare("SELECT advisory_id, status, next_at, last_error, attempt, send_key FROM deliveries WHERE watchlist_id = ? ORDER BY advisory_id")
    .bind(list)
    .all<Row>();
  return results;
}

async function counter(windowKey: string): Promise<number> {
  const r = await env.DB.prepare("SELECT n FROM send_counters WHERE window_key = ?").bind(windowKey).first<{ n: number }>();
  return r?.n ?? 0;
}

async function mailWarning(): Promise<string | null> {
  const r = await env.DB.prepare("SELECT last_warning FROM sources WHERE id = 'mail'").first<{ last_warning: string | null }>();
  return r?.last_warning ?? null;
}

// The idempotency key the ticket names: sha256 of the list id plus the sorted advisory ids.
async function expectedKey(list: string, ids: string[]): Promise<string> {
  return sha256Hex(`${list}\n${[...ids].sort().join("\n")}`);
}

// A D1 binding whose next batch with ALERT_DELIVERED_SQL fails (the whole batch rolls back).
function failDeliveredOnce(times = 1): D1Database {
  let left = times;
  const broken = "UPDATE no_such_table_tcs139 SET a = ?1 WHERE b = ?2 AND c = ?3 AND d = ?4";
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (sql === ALERT_DELIVERED_SQL && left > 0) {
            left -= 1;
            return target.prepare(broken);
          }
          return target.prepare(sql);
        };
      }
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

// Records every message; throws the queued errors first, then accepts.
class ScriptedMailer implements Mailer {
  calls: MailMessage[] = [];
  constructor(private readonly errors: unknown[] = []) {}
  async send(msg: MailMessage): Promise<void> {
    this.calls.push(msg);
    const err = this.errors.shift();
    if (err !== undefined) throw err;
  }
}

const noSleep = async (): Promise<void> => {};

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  const ts = new Date().toISOString();
  for (const id of madeLists.splice(0)) await env.DB.prepare("UPDATE watchlists SET paused_at = ? WHERE id = ?").bind(ts, id).run();
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('mail.send_interval_ms', 'mail.send_timeout_ms')").run();
});

describe("TCS-139 exactly-once alert send", () => {
  it("D1 failure after provider success -> exactly 1 message across 3 passes; rows end delivered", async () => {
    const now = new Date(Date.UTC(2044, 1, 3, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 2);
    const lease = await getSettingInt(env.DB, "mail.alerts_lease_seconds", FALLBACK_ALERTS_LEASE_SECONDS);

    // Pass 1: the provider accepts, then the delivered write fails.
    await sendAlertEmails({ ...(env as unknown as Env), DB: failDeliveredOnce() }, now, { sleep: noSleep });
    expect(await readFakeOutbox(env.CURSORS, key.email)).toHaveLength(1);
    const left = await rowsOf(list);
    expect(left.map((r) => r.status)).toEqual(["sending", "sending"]);
    const sendKey = await expectedKey(list, ids);
    expect(left.map((r) => r.send_key)).toEqual([sendKey, sendKey]);

    // Pass 2 after the lease: the group is re-sent with the same key; the provider (fake) dedups it.
    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + (lease + 1) * 1000), { sleep: noSleep });
    // Pass 3: nothing is due.
    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + 2 * 86_400_000), { sleep: noSleep });

    const mails = await readFakeOutbox(env.CURSORS, key.email);
    expect(mails).toHaveLength(1);
    expect(mails[0].idempotencyKey).toBe(sendKey);
    expect((await rowsOf(list)).map((r) => r.status)).toEqual(["delivered", "delivered"]);
  });

  it("timeout then retry, same key: both calls carry idempotencyKey = sha256(list + sorted ids)", async () => {
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date(Date.UTC(2044, 1, 6, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 3);
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const mailer = new ScriptedMailer([timeout]);

    // A fixed clock: the pass clock is now + wall ms per list, so next_at below is exact.
    await sendAlertEmails(env as unknown as Env, now, { mailer, clock: () => now, sleep: noSleep });
    // Ambiguous: attempt + 1 and the backoff, key kept.
    const mid = await rowsOf(list);
    expect(mid.map((r) => [r.status, r.attempt, r.last_error])).toEqual(Array.from({ length: 3 }, () => ["pending", 1, "mail_send"]));
    expect(mid[0].next_at).toBe(new Date(now.getTime() + backoff[0] * 1000).toISOString());

    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + (backoff[0] + 1) * 1000), { mailer, sleep: noSleep });

    const want = await expectedKey(list, ids);
    expect(mailer.calls).toHaveLength(2);
    expect(mailer.calls.map((m) => m.idempotencyKey)).toEqual([want, want]);
    expect((await rowsOf(list)).map((r) => r.status)).toEqual(["delivered", "delivered", "delivered"]);
  });

  it("a pass that runs past the lease does not re-claim rows: each list's lease starts at its own clock", async () => {
    const lease = await getSettingInt(env.DB, "mail.alerts_lease_seconds", FALLBACK_ALERTS_LEASE_SECONDS);
    const now = new Date(Date.UTC(2044, 1, 9, 8, 0, 0));
    const later = new Date(now.getTime() + (lease + 60) * 1000);
    const k1 = await seedEmailKey();
    const k2 = await seedEmailKey();
    const a = await seedDueList(k1.id, now);
    const b = await seedDueList(k2.id, now);
    const times = [now, later];
    const clock = vi.fn(() => times.shift() ?? later);
    const mailer = new ScriptedMailer();

    // Every delivered write fails, so the rows stay 'sending' at their lease end.
    await sendAlertEmails({ ...(env as unknown as Env), DB: failDeliveredOnce(2) }, now, { mailer, clock, sleep: noSleep });

    expect(mailer.calls).toHaveLength(2);
    const firstTo = mailer.calls[0].to;
    const [first, second] = firstTo === k1.email ? [a.list, b.list] : [b.list, a.list];
    expect((await rowsOf(first))[0]).toMatchObject({ status: "sending", next_at: new Date(now.getTime() + lease * 1000).toISOString() });
    expect((await rowsOf(second))[0]).toMatchObject({ status: "sending", next_at: new Date(later.getTime() + lease * 1000).toISOString() });

    // A parallel claim at the time the second list was mailed claims 0 of its rows.
    const { results } = await env.DB.prepare(ALERT_CLAIM_SQL).bind(second, later.toISOString(), new Date(later.getTime() + lease * 1000).toISOString(), 100).all();
    expect(results).toHaveLength(0);
  });

  it.each([429, 503])("a %i leaves the attempt count unchanged, keeps the rows queued, refunds the caps and stops the pass", async (status) => {
    const now = new Date(Date.UTC(2044, 1, status === 429 ? 12 : 15, 8, 0, 0));
    const day = now.toISOString().slice(0, 10);
    const retry = await getSettingInt(env.DB, "mail.provider_retry_seconds", 300);
    const k1 = await seedEmailKey();
    const k2 = await seedEmailKey();
    const a = await seedDueList(k1.id, now);
    const b = await seedDueList(k2.id, now);
    const mailer = new ScriptedMailer([new MailSendError(status, "fixture"), new MailSendError(status, "fixture")]);

    const sum = await sendAlertEmails(env as unknown as Env, now, { mailer, clock: () => now, sleep: noSleep });

    // Back off: the second list is not attempted in this pass.
    expect(mailer.calls).toHaveLength(1);
    expect(sum.emails).toBe(0);
    const [tried, untried] = mailer.calls[0].to === k1.email ? [a.list, b.list] : [b.list, a.list];
    expect(await rowsOf(tried)).toEqual([
      expect.objectContaining({ status: "pending", attempt: 0, last_error: `mail_provider_${status}`, next_at: new Date(now.getTime() + retry * 1000).toISOString() }),
    ]);
    expect((await rowsOf(tried))[0].send_key).toBe(mailer.calls[0].idempotencyKey);
    expect(await rowsOf(untried)).toEqual([expect.objectContaining({ status: "pending", attempt: 0, last_error: null })]);
    // Caps refunded: no mail went out.
    expect(await counter(`alertday:${day}`)).toBe(0);
    expect(await counter(`day:${day}`)).toBe(0);
    expect(await counter(`alertbox:${await sha256Hex(mailboxOf(mailer.calls[0].to))}:${day}`)).toBe(0);
  });

  it("two lists: one sleep of mail.send_interval_ms between sends", async () => {
    await setSetting("mail.send_interval_ms", "250");
    const now = new Date(Date.UTC(2044, 1, 18, 8, 0, 0));
    const k1 = await seedEmailKey();
    const k2 = await seedEmailKey();
    await seedDueList(k1.id, now);
    await seedDueList(k2.id, now);
    const sleep = vi.fn(async (_ms: number) => {});

    const sum = await sendAlertEmails(env as unknown as Env, now, { sleep });

    expect(sum.emails).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it("timeout knob not below lease sends nothing: rows pending, one knob_out_of_range line, mail warning", async () => {
    const lease = await getSettingInt(env.DB, "mail.alerts_lease_seconds", FALLBACK_ALERTS_LEASE_SECONDS);
    await setSetting("mail.send_timeout_ms", String(lease * 1000));
    const now = new Date(Date.UTC(2044, 1, 21, 8, 0, 0));
    const key = await seedEmailKey();
    const { list } = await seedDueList(key.id, now);
    const mailer = new ScriptedMailer();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const sum = await sendAlertEmails(env as unknown as Env, now, { mailer, sleep: noSleep });

    expect(sum.emails).toBe(0);
    expect(mailer.calls).toHaveLength(0);
    expect(await rowsOf(list)).toEqual([expect.objectContaining({ status: "pending", attempt: 0, last_error: null })]);
    const lines = err.mock.calls.map((x) => JSON.parse(String(x[0])) as Record<string, unknown>);
    expect(lines.filter((l) => l.alert === "knob_out_of_range" && l.knob === "mail.send_timeout_ms")).toHaveLength(1);
    expect(await mailWarning()).toContain("mail.send_timeout_ms");
  });

  it("a rejected send (422) uses an attempt and drops the key, so the retry is a fresh mail", async () => {
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date(Date.UTC(2044, 1, 24, 8, 0, 0));
    const key = await seedEmailKey();
    const { list } = await seedDueList(key.id, now);
    const mailer = new ScriptedMailer([new MailSendError(422, "fixture")]);

    await sendAlertEmails(env as unknown as Env, now, { mailer, clock: () => now, sleep: noSleep });

    expect(await rowsOf(list)).toEqual([
      expect.objectContaining({ status: "pending", attempt: 1, last_error: "mail_send", send_key: null, next_at: new Date(now.getTime() + backoff[0] * 1000).toISOString() }),
    ]);
  });

  it("mixed attempts + ambiguous send: the keyed group is re-sent whole, so no row is delivered without a mail", async () => {
    // Refute review finding 1. Rows with attempt 0 and 1 in one claim get
    // different backoff next_at values after an ambiguous failure, but keep one
    // send_key. The re-send must carry every row of that key; else the part
    // due later is answered 409 invalid_idempotent_request (the fake mirrors
    // Resend) and marked delivered with no mail that held it.
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    expect(backoff.length).toBeGreaterThanOrEqual(2);
    expect(backoff[1]).toBeGreaterThan(backoff[0]);
    const now = new Date(Date.UTC(2044, 2, 2, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 1);
    const adv = await seedAdvisory({ component: uid("comp139") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", attempt: 1, next_at: new Date(now.getTime() - 1000).toISOString() });
    const all = [...ids, adv.id];

    // First send: a network error before the provider (ambiguous); then the env fake.
    const inner = new FakeMailer(env.CURSORS);
    let first = true;
    const mailer: Mailer = {
      async send(msg) {
        if (first) {
          first = false;
          throw new TypeError("network connection lost");
        }
        await inner.send(msg);
      },
    };

    await sendAlertEmails(env as unknown as Env, now, { mailer, clock: () => now, sleep: noSleep });
    const mid = await rowsOf(list);
    expect(new Set(mid.map((r) => r.send_key)).size).toBe(1);
    expect(new Set(mid.map((r) => r.next_at)).size).toBe(2);

    // Only the attempt-0 row is due here; the whole group goes out.
    const t2 = new Date(now.getTime() + (backoff[0] + 1) * 1000);
    await sendAlertEmails(env as unknown as Env, t2, { mailer, clock: () => t2, sleep: noSleep });
    // Past the attempt-1 backoff: nothing is left to send.
    const t3 = new Date(now.getTime() + (backoff[1] + 1) * 1000);
    await sendAlertEmails(env as unknown as Env, t3, { mailer, clock: () => t3, sleep: noSleep });

    const box = await readFakeOutbox(env.CURSORS, key.email);
    expect(box).toHaveLength(1);
    for (const id of all) expect(box[0].text).toContain(encodeURIComponent(id));
    expect((await rowsOf(list)).map((r) => r.status)).toEqual(["delivered", "delivered"]);
  });

  it("the group claim takes nothing while a row of the key is 'sending' under a live lease", async () => {
    const lease = await getSettingInt(env.DB, "mail.alerts_lease_seconds", FALLBACK_ALERTS_LEASE_SECONDS);
    const now = new Date(Date.UTC(2044, 2, 5, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 2);
    const live = new Date(now.getTime() + lease * 1000).toISOString();
    await env.DB.prepare("UPDATE deliveries SET send_key = 'k-live-139' WHERE watchlist_id = ?").bind(list).run();
    await env.DB.prepare("UPDATE deliveries SET status = 'sending', next_at = ? WHERE watchlist_id = ? AND advisory_id = ?").bind(live, list, ids[0]).run();

    const { results } = await env.DB.prepare(ALERT_GROUP_CLAIM_SQL).bind(list, now.toISOString(), live).all();

    expect(results).toHaveLength(0);
  });

  it("an already_sent answer (409 invalid_idempotent_request) marks the rows delivered without a second mail", async () => {
    const now = new Date(Date.UTC(2044, 1, 27, 8, 0, 0));
    const key = await seedEmailKey();
    const { list } = await seedDueList(key.id, now);
    const mailer = new ScriptedMailer([new MailSendError(409, "fixture", "invalid_idempotent_request")]);

    const sum = await sendAlertEmails(env as unknown as Env, now, { mailer, sleep: noSleep });

    expect(mailer.calls).toHaveLength(1);
    expect(sum.emails).toBe(1);
    expect((await rowsOf(list)).map((r) => r.status)).toEqual(["delivered"]);
  });
});

// TCS-139 T6 (item 5): a write that moves rows to 'failed' also writes the
// sources 'mail' warning that GET /v1/status shows. Count and reason only (T10a: no list id).
describe("TCS-139 failed row warning", () => {
  async function clearWarning(): Promise<void> {
    await env.DB.prepare("UPDATE sources SET last_warning = NULL, last_run_at = NULL WHERE id = 'mail'").run();
  }

  it("failed row warning: a 422 past the last backoff step ends failed and the warning holds count and reason, no list id, no email", async () => {
    await clearWarning();
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date(Date.UTC(2044, 2, 3, 8, 0, 0));
    const key = await seedEmailKey();
    const { list } = await seedDueList(key.id, now, 2);
    await env.DB.prepare("UPDATE deliveries SET attempt = ? WHERE watchlist_id = ?").bind(backoff.length, list).run();
    const mailer = new ScriptedMailer([new MailSendError(422, "fixture")]);

    await sendAlertEmails(env as unknown as Env, now, { mailer, sleep: noSleep });

    expect((await rowsOf(list)).map((r) => [r.status, r.last_error])).toEqual([
      ["failed", "mail_send"],
      ["failed", "mail_send"],
    ]);
    const w = await mailWarning();
    expect(w).toBe("alert mail failed: 2 rows: mail_send");
    expect(w).not.toContain(list);
    expect(w).not.toContain("@");
    const at = await env.DB.prepare("SELECT last_run_at FROM sources WHERE id = 'mail'").first<{ last_run_at: string }>();
    expect(at?.last_run_at).toBe(now.toISOString());
  });

  it("failed row warning: no recipient (the key is gone) writes the warning with reason no_recipient", async () => {
    await clearWarning();
    const now = new Date(Date.UTC(2044, 2, 6, 8, 0, 0));
    const key = await seedEmailKey();
    const { list } = await seedDueList(key.id, now);
    await env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(key.id).run();

    await sendAlertEmails(env as unknown as Env, now, { mailer: new ScriptedMailer(), sleep: noSleep });

    expect((await rowsOf(list)).map((r) => r.status)).toEqual(["failed"]);
    expect(await mailWarning()).toBe("alert mail failed: 1 rows: no_recipient");
  });

  it("failed row warning: a row with no stored advisory writes the warning with reason advisory_missing", async () => {
    await clearWarning();
    const now = new Date(Date.UTC(2044, 2, 9, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 2);
    await env.DB.prepare("DELETE FROM advisories WHERE id = ?").bind(ids[0]).run();
    const mailer = new ScriptedMailer();

    await sendAlertEmails(env as unknown as Env, now, { mailer, sleep: noSleep });

    expect(mailer.calls).toHaveLength(1);
    const st = new Map((await rowsOf(list)).map((r) => [r.advisory_id, r.status]));
    expect(st.get(ids[0])).toBe("failed");
    expect(st.get(ids[1])).toBe("delivered");
    expect(await mailWarning()).toBe("alert mail failed: 1 rows: advisory_missing");
  });

  it("failed row warning: a retry that leaves rows pending writes no warning", async () => {
    await clearWarning();
    const now = new Date(Date.UTC(2044, 2, 12, 8, 0, 0));
    const key = await seedEmailKey();
    const { list } = await seedDueList(key.id, now);
    const mailer = new ScriptedMailer([new MailSendError(422, "fixture")]);

    await sendAlertEmails(env as unknown as Env, now, { mailer, sleep: noSleep });

    expect((await rowsOf(list)).map((r) => r.status)).toEqual(["pending"]);
    expect(await mailWarning()).toBeNull();
  });
});
