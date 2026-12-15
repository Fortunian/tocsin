import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { sendAlertEmails } from "../../src/mail/alerts";
import { readFakeOutbox } from "../../src/mail/fake";
import { importUnsubscribeKey, unsubscribeToken } from "../../src/mail/unsubscribe-token";
import { enqueueDeliveries } from "../../src/queue/enqueue";
import { EMAIL_SWITCH_CURSOR_SQL, EMAIL_SWITCH_SKIP_SQL } from "../../src/routes/watchlists";
import { call, newKey } from "../routes/keys-helpers.tcs-8";
import { FakeQueue, envWith, insertDelivery, uid } from "../queue/helpers.tcs-11";
import { seedAdvisory, topCursor } from "./helpers.tcs-37";

// TCS-139 item 4: a change of delivery to email (create, PATCH, re-enable
// after an unsubscribe) moves the list cursor to the feed head, so the list
// never mails its backlog. Production entry points: POST and PATCH
// /v1/watchlists, POST /v1/unsubscribe, then the cron passes
// enqueueDeliveries and sendAlertEmails. Each test uses its own key and its
// own component, so no other row matches its filter.

async function createList(key: string, comp: string, delivery?: "email" | "webhook"): Promise<{ id: string; cursor: number }> {
  const extra = delivery === "webhook" ? { delivery, webhook_url: "https://hooks.example.test/tcs139" } : delivery ? { delivery } : {};
  const res = await call("POST", "/v1/watchlists", { key, body: { name: "cursor139", components: [comp], ...extra } });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; cursor: number };
}

async function cursorOf(id: string): Promise<number> {
  const r = await env.DB.prepare("SELECT cursor FROM watchlists WHERE id = ?").bind(id).first<{ cursor: number }>();
  return r!.cursor;
}

async function rowsOf(id: string): Promise<{ advisory_id: string; status: string; last_error: string | null }[]> {
  const { results } = await env.DB.prepare("SELECT advisory_id, status, last_error FROM deliveries WHERE watchlist_id = ? ORDER BY cursor")
    .bind(id)
    .all<{ advisory_id: string; status: string; last_error: string | null }>();
  return results;
}

async function alertMails(email: string): Promise<number> {
  const mails = await readFakeOutbox(env.CURSORS, email.trim().toLowerCase());
  return mails.filter((m) => m.subject.startsWith("Tocsin: ") && m.subject.includes("new advisor")).length;
}

async function seedMany(comp: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await seedAdvisory({ component: comp });
}

async function tick(): Promise<void> {
  await enqueueDeliveries(envWith(new FakeQueue()), new Date());
  await sendAlertEmails(env as unknown as Env, new Date());
}

function patch(key: string, id: string, delivery: string): Promise<Response> {
  return call("PATCH", `/v1/watchlists/${id}`, { key, body: { delivery } });
}

async function unsubscribe(id: string): Promise<void> {
  const kek = (env as unknown as { WEBHOOK_KEK: string }).WEBHOOK_KEK;
  const token = await unsubscribeToken(await importUnsubscribeKey(kek), id);
  const res = await call("POST", "/v1/unsubscribe", {
    rawBody: new URLSearchParams({ list: id, token }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  expect(res.status).toBe(200);
}

describe("TCS-139 email cursor", () => {
  it("PATCH to email on a never-polled list moves the cursor to the feed head: 50 old advisories send 0 rows and 0 mails; 1 new one sends 1 row", async () => {
    const { key, email } = await newKey();
    const comp = uid("comp139c");
    const list = await createList(key, comp);
    await seedMany(comp, 50);
    expect(await cursorOf(list.id)).toBe(list.cursor);

    expect((await patch(key, list.id, "email")).status).toBe(200);
    expect(await cursorOf(list.id)).toBe(await topCursor());

    await tick();
    expect(await rowsOf(list.id)).toHaveLength(0);
    expect(await alertMails(email)).toBe(0);

    const fresh = await seedAdvisory({ component: comp });
    await enqueueDeliveries(envWith(new FakeQueue()), new Date());
    const rows = await rowsOf(list.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ advisory_id: fresh.id, status: "pending" });
  });

  it("create with email starts at the feed head", async () => {
    const { key } = await newKey();
    const comp = uid("comp139c");
    await seedAdvisory({ component: comp });
    const list = await createList(key, comp, "email");
    expect(list.cursor).toBe(await topCursor());
    expect(await cursorOf(list.id)).toBe(list.cursor);
    await enqueueDeliveries(envWith(new FakeQueue()), new Date());
    expect(await rowsOf(list.id)).toHaveLength(0);
  });

  it("re-enable after an unsubscribe: 50 advisories while unsubscribed send 0 rows and 0 mails", async () => {
    const { key, email } = await newKey();
    const comp = uid("comp139c");
    const list = await createList(key, comp, "email");
    await unsubscribe(list.id);
    await seedMany(comp, 50);

    expect((await patch(key, list.id, "email")).status).toBe(200);
    await tick();
    expect(await rowsOf(list.id)).toHaveLength(0);
    expect(await alertMails(email)).toBe(0);
  });

  it("email -> email does not move the cursor (the enqueue pass owns it)", async () => {
    const { key } = await newKey();
    const comp = uid("comp139c");
    const list = await createList(key, comp, "email");
    await seedAdvisory({ component: comp });
    const before = await cursorOf(list.id);
    expect((await patch(key, list.id, "email")).status).toBe(200);
    expect(await cursorOf(list.id)).toBe(before);
  });

  it("PATCH to email by another key answers 404 and the list cursor and rows are unchanged", async () => {
    const owner = await newKey();
    const other = await newKey();
    const comp = uid("comp139c");
    const list = await createList(owner.key, comp, "webhook");
    const adv = await seedAdvisory({ component: comp });
    await insertDelivery({ watchlist_id: list.id, advisory_id: adv.id, cursor: adv.cursor, status: "pending" });
    const before = await cursorOf(list.id);

    expect((await patch(other.key, list.id, "email")).status).toBe(404);
    expect(await cursorOf(list.id)).toBe(before);
    expect(await rowsOf(list.id)).toEqual([{ advisory_id: adv.id, status: "pending", last_error: null }]);
  });

  it("a webhook list with a pending row: PATCH to email marks the row skipped with delivery_changed", async () => {
    const { key, email } = await newKey();
    const comp = uid("comp139c");
    const list = await createList(key, comp, "webhook");
    const adv = await seedAdvisory({ component: comp });
    await insertDelivery({ watchlist_id: list.id, advisory_id: adv.id, cursor: adv.cursor, status: "pending" });
    const done = await seedAdvisory({ component: comp });
    await insertDelivery({ watchlist_id: list.id, advisory_id: done.id, cursor: done.cursor, status: "delivered", delivered_at: new Date().toISOString() });

    expect((await patch(key, list.id, "email")).status).toBe(200);
    expect(await rowsOf(list.id)).toEqual([
      { advisory_id: adv.id, status: "skipped", last_error: "delivery_changed" },
      { advisory_id: done.id, status: "delivered", last_error: null },
    ]);
    await tick();
    expect(await alertMails(email)).toBe(0);
  });

  it("EXPLAIN QUERY PLAN: the skip uses idx_deliveries_watchlist_status_next_at and the cursor move uses the primary key; no SCAN of deliveries or watchlists", async () => {
    const plan = async (sql: string, ...args: unknown[]): Promise<string> => {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>();
      return results.map((r) => r.detail).join("\n");
    };
    const skip = await plan(EMAIL_SWITCH_SKIP_SQL, "wl_x", "key_x", new Date().toISOString());
    expect(skip).toMatch(/SEARCH deliveries USING (COVERING )?INDEX idx_deliveries_watchlist_status_next_at/);
    expect(skip).not.toMatch(/SCAN (deliveries|watchlists)\b/);
    const cur = await plan(EMAIL_SWITCH_CURSOR_SQL, "wl_x", "key_x");
    expect(cur).not.toMatch(/SCAN (deliveries|watchlists|advisories)\b(?! USING)/);
  });
});
