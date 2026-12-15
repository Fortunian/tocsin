import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { getSettingIntList } from "../../src/lib/settings";
import { alertSendKey, sendAlertEmails } from "../../src/mail/alerts";
import { MailSendError, type MailMessage, type Mailer } from "../../src/mail/send";
import { sha256Hex } from "../../src/middleware/auth";
import { FALLBACK_BACKOFF_SECONDS } from "../../src/queue/run";
import type { WatchlistFilter } from "../../src/watchlists/filter";
import { insertDelivery, uid } from "../queue/helpers.tcs-11";
import { seedAdvisory } from "../watch/helpers.tcs-37";
import { get } from "../routes/seed.tcs-3";

// TCS-139 T10: two lens NOTEs on this ticket's own items.
// (a) GET /v1/status is public: the mail warning holds the row count and the
//     reason, never the list id (another tenant's id) and never an email.
// (b) After a rejected send (other 4xx) the key is cleared; the next fresh
//     claim must use a NEW idempotency key, so a provider that kept the old key
//     cannot answer 409 invalid_idempotent_request for a mail it never accepted.
//     An ambiguous send (timeout, network) keeps the key for the retry.
// Production entry point: sendAlertEmails (the ingest cron's mail pass) with a
// test mailer through the deps.mailer seam, and GET /v1/status through the worker.

const EMPTY: WatchlistFilter = { ecosystems: [], components: [], runtimes: {}, min_severity: null, exploited_only: false };
const madeLists: string[] = [];

async function seedEmailKey(): Promise<{ id: string; email: string }> {
  const id = uid("key_notes139");
  const email = `${id}@inbox.example.test`;
  const ts = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
    .bind(id, `hash-fixture-${id}`, email, ts, ts)
    .run();
  return { id, email };
}

async function seedDueList(keyId: string, now: Date, n = 1): Promise<{ list: string; ids: string[] }> {
  const list = uid("wl_notes139");
  await env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
     VALUES (?, ?, 'notes139', ?, 0, 'email', NULL, NULL, ?)`,
  )
    .bind(list, keyId, JSON.stringify(EMPTY), new Date().toISOString())
    .run();
  madeLists.push(list);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const adv = await seedAdvisory({ component: uid("compnotes139") });
    await insertDelivery({ watchlist_id: list, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });
    ids.push(adv.id);
  }
  return { list, ids };
}

async function statuses(list: string): Promise<Array<[string, number, string | null]>> {
  const { results } = await env.DB.prepare("SELECT status, attempt, send_key FROM deliveries WHERE watchlist_id = ? ORDER BY advisory_id")
    .bind(list)
    .all<{ status: string; attempt: number; send_key: string | null }>();
  return results.map((r) => [r.status, r.attempt, r.send_key]);
}

// The ticket's formula: sha256 hex of the list id plus the sorted advisory ids.
function ticketKey(list: string, ids: string[]): Promise<string> {
  return sha256Hex(`${list}\n${[...ids].sort().join("\n")}`);
}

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
});

describe("TCS-139 T10a public mail warning", () => {
  it("no list id in public warning: a 422 past the last step -> /v1/status shows count and reason, not the list id", async () => {
    await env.DB.prepare("UPDATE sources SET last_warning = NULL, last_run_at = NULL WHERE id = 'mail'").run();
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date(Date.UTC(2045, 0, 3, 8, 0, 0));
    const key = await seedEmailKey();
    const { list } = await seedDueList(key.id, now, 2);
    await env.DB.prepare("UPDATE deliveries SET attempt = ? WHERE watchlist_id = ?").bind(backoff.length, list).run();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await sendAlertEmails(env as unknown as Env, now, { mailer: new ScriptedMailer([new MailSendError(422, "fixture")]), sleep: noSleep });

    expect((await statuses(list)).map((r) => r[0])).toEqual(["failed", "failed"]);
    const res = await get("/v1/status", "203.0.113.141");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mail?: { last_warning: string | null; last_warning_at: string | null } };
    const w = body.mail?.last_warning ?? "";
    expect(w).toBe("alert mail failed: 2 rows: mail_send");
    expect(w).not.toContain(list);
    expect(w).not.toContain(key.id);
    expect(w).not.toContain("@");
    // The list id stays in the operator log line.
    const errors = errSpy.mock.calls.map((a) => String(a[0]));
    expect(errors.some((l) => l.includes(list) && l.includes("mail_send"))).toBe(true);
  });
});

describe("TCS-139 T10b idempotency key after a rejected or ambiguous send", () => {
  it("first key = sha256(list + sorted ids) (the ticket's formula)", async () => {
    const now = new Date(Date.UTC(2045, 0, 6, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 3);
    const mailer = new ScriptedMailer();

    await sendAlertEmails(env as unknown as Env, now, { mailer, sleep: noSleep });

    expect(mailer.calls).toHaveLength(1);
    expect(mailer.calls[0].idempotencyKey).toBe(await ticketKey(list, ids));
    expect(await alertSendKey(list, ids)).toBe(await ticketKey(list, ids));
    expect(await alertSendKey(list, ids, 0)).toBe(await ticketKey(list, ids));
  });

  it("422 then fresh claim -> new key: the second send of the same rows carries a different idempotency key", async () => {
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date(Date.UTC(2045, 0, 9, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 2);
    const mailer = new ScriptedMailer([new MailSendError(422, "fixture")]);

    await sendAlertEmails(env as unknown as Env, now, { mailer, clock: () => now, sleep: noSleep });
    // Rejected: attempt + 1, key cleared, rows wait the backoff.
    expect(await statuses(list)).toEqual([
      ["pending", 1, null],
      ["pending", 1, null],
    ]);

    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + (backoff[0] + 1) * 1000), { mailer, sleep: noSleep });

    expect(mailer.calls).toHaveLength(2);
    const [k1, k2] = mailer.calls.map((m) => m.idempotencyKey);
    expect(k1).toBe(await ticketKey(list, ids));
    expect(k2).toBeTruthy();
    expect(k2).not.toBe(k1);
    expect(k2).toBe(await sha256Hex(`${list}\n${[...ids].sort().join("\n")}\n#1`));
    expect((await statuses(list)).map((r) => r[0])).toEqual(["delivered", "delivered"]);
  });

  it("TypeError then retry -> same key: an ambiguous network error keeps the stamped key", async () => {
    const backoff = await getSettingIntList(env.DB, "webhooks.backoff_seconds", FALLBACK_BACKOFF_SECONDS);
    const now = new Date(Date.UTC(2045, 0, 12, 8, 0, 0));
    const key = await seedEmailKey();
    const { list, ids } = await seedDueList(key.id, now, 2);
    const mailer = new ScriptedMailer([new TypeError("network connection lost")]);

    await sendAlertEmails(env as unknown as Env, now, { mailer, clock: () => now, sleep: noSleep });
    const want = await ticketKey(list, ids);
    expect(await statuses(list)).toEqual([
      ["pending", 1, want],
      ["pending", 1, want],
    ]);

    await sendAlertEmails(env as unknown as Env, new Date(now.getTime() + (backoff[0] + 1) * 1000), { mailer, sleep: noSleep });

    expect(mailer.calls.map((m) => m.idempotencyKey)).toEqual([want, want]);
    expect((await statuses(list)).map((r) => r[0])).toEqual(["delivered", "delivered"]);
  });
});
