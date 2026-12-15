import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { sendAlertEmails } from "../../src/mail/alerts";
import { FAKE_FAIL_FROM, readFakeOutbox } from "../../src/mail/fake";
import type { WatchlistFilter } from "../../src/watchlists/filter";
import { insertDelivery, uid } from "../queue/helpers.tcs-11";
import { seedAdvisory } from "../watch/helpers.tcs-37";

// TCS-139 budget (BH-7563 rule 6): an alert pass that uses every new path of
// TCS-139 (List-Unsubscribe headers, the idempotency key, a cap defer and a
// provider back-off) makes 0 network calls. The pass gets no mailer seam, so
// it goes through getMailer, and vitest.config.ts binds MAIL_TRANSPORT=fake.

const EMPTY: WatchlistFilter = { ecosystems: [], components: [], runtimes: {}, min_severity: null, exploited_only: false };
const madeLists: string[] = [];
const restore: Array<[string, string | null]> = [];

async function setSetting(key: string, value: string): Promise<void> {
  const old = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  restore.push([key, old?.value ?? null]);
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

async function seedEmailKey(email: string): Promise<string> {
  const id = uid("key_tcs139b");
  const ts = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
    .bind(id, `hash-fixture-${id}`, email, ts, ts)
    .run();
  return id;
}

async function seedDueList(keyId: string, now: Date): Promise<string> {
  const id = uid("wl_tcs139b");
  await env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
     VALUES (?, ?, 'tcs139b', ?, 0, 'email', NULL, NULL, ?)`,
  )
    .bind(id, keyId, JSON.stringify(EMPTY), new Date().toISOString())
    .run();
  madeLists.push(id);
  const adv = await seedAdvisory({ component: uid("comp139b") });
  await insertDelivery({ watchlist_id: id, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });
  return id;
}

async function rowOf(list: string): Promise<{ status: string; last_error: string | null; attempt: number }> {
  return (await env.DB.prepare("SELECT status, last_error, attempt FROM deliveries WHERE watchlist_id = ?")
    .bind(list)
    .first<{ status: string; last_error: string | null; attempt: number }>())!;
}

afterEach(async () => {
  vi.restoreAllMocks();
  const ts = new Date().toISOString();
  for (const id of madeLists.splice(0)) await env.DB.prepare("UPDATE watchlists SET paused_at = ? WHERE id = ?").bind(ts, id).run();
  for (const [key, value] of restore.splice(0).reverse()) {
    if (value === null) await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
    else await env.DB.prepare("UPDATE settings SET value = ? WHERE key = ?").bind(value, key).run();
  }
});

describe("mail seam budget (TCS-139)", () => {
  it("a pass with headers, idempotency key, a cap defer and a provider back-off makes 0 fetch calls", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spy = vi.spyOn(globalThis, "fetch");
    const noWait = async () => {};

    // Pass 1: two plus-aliases of one mailbox, per-mailbox cap 1.
    // One list mails (headers + key), the other is deferred mail_cap_mailbox.
    await setSetting("mail.alerts_per_key_per_day", "1");
    const now = new Date(Date.UTC(2044, 1, 3, 8, 0, 0));
    const local = `bg${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const a1 = `${local}+1@example.test`;
    const a2 = `${local}+2@example.test`;
    const l1 = await seedDueList(await seedEmailKey(a1), now);
    const l2 = await seedDueList(await seedEmailKey(a2), now);
    await sendAlertEmails(env as unknown as Env, now, { sleep: noWait });

    const sent = [...(await readFakeOutbox(env.CURSORS, a1)), ...(await readFakeOutbox(env.CURSORS, a2))];
    expect(sent).toHaveLength(1);
    expect(sent[0].idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    expect(sent[0].headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(sent[0].headers?.["List-Unsubscribe"]).toMatch(/^<https:\/\/.+\/v1\/unsubscribe\?/);
    const states = [await rowOf(l1), await rowOf(l2)].map((r) => `${r.status}:${r.last_error}`).sort();
    expect(states).toEqual(["delivered:null", "pending:mail_cap_mailbox"]);

    // Pass 2: the fake provider answers 500. The rows back off, attempt unchanged.
    // A 5xx stops the rest of the pass, so the pass-1 lists are paused first.
    await env.DB.prepare("UPDATE watchlists SET paused_at = ? WHERE id IN (?, ?)").bind(now.toISOString(), l1, l2).run();
    await setSetting("mail.from_address", FAKE_FAIL_FROM);
    const later = new Date(Date.UTC(2044, 1, 4, 8, 0, 0));
    const b = `bf${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}@example.test`;
    const l3 = await seedDueList(await seedEmailKey(b), later);
    await sendAlertEmails(env as unknown as Env, later, { sleep: noWait });
    expect(await readFakeOutbox(env.CURSORS, b)).toHaveLength(0);
    const r3 = await rowOf(l3);
    expect(r3.status).toBe("pending");
    expect(r3.attempt).toBe(0);
    expect(r3.last_error).toMatch(/^mail_provider_5\d\d$/);

    expect(spy).not.toHaveBeenCalled();
  });
});
