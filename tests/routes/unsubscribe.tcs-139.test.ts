import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { sendAlertEmails } from "../../src/mail/alerts";
import { readFakeOutbox } from "../../src/mail/fake";
import { importUnsubscribeKey, unsubscribeToken } from "../../src/mail/unsubscribe-token";
import { insertDelivery } from "../queue/helpers.tcs-11";
import { seedAdvisory } from "../watch/helpers.tcs-37";
import { call } from "./keys-helpers.tcs-8";

// TCS-139 item 1: the confirm page sends Referrer-Policy: no-referrer, so a
// browser posts the form with `Origin: null`. The signed token is the
// authority; a real foreign origin stays 403; GET writes nothing.
// Item 6 receiver: an RFC 8058 one-click POST carries list and token in the URL.

function uid(p: string): string {
  return `${p}_${crypto.randomUUID().replace(/-/g, "")}`;
}

async function seedEmailList(): Promise<string> {
  const keyId = uid("key_tcs139u");
  const ts = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
    .bind(keyId, `hash-fixture-${keyId}`, `${keyId}@example.test`, ts, ts)
    .run();
  const id = uid("wl_tcs139u");
  await env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
     VALUES (?, ?, 'tcs139u', '{}', 0, 'email', NULL, NULL, ?)`,
  )
    .bind(id, keyId, ts)
    .run();
  return id;
}

async function delivery(id: string): Promise<string | undefined> {
  const r = await env.DB.prepare("SELECT delivery FROM watchlists WHERE id = ?").bind(id).first<{ delivery: string }>();
  return r?.delivery;
}

async function tokenFor(id: string): Promise<string> {
  const kek = (env as unknown as { WEBHOOK_KEK: string }).WEBHOOK_KEK;
  return unsubscribeToken(await importUnsubscribeKey(kek), id);
}

function post(list: string, token: string, headers: Record<string, string> = {}): Promise<Response> {
  return call("POST", "/v1/unsubscribe", {
    rawBody: new URLSearchParams({ list, token }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
  });
}

describe("TCS-139 unsubscribe POST", () => {
  it("Origin null with a valid token sets the list to poll", async () => {
    const id = await seedEmailList();
    const res = await post(id, await tokenFor(id), { Origin: "null" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Unsubscribed");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(await delivery(id)).toBe("poll");
  });

  it("foreign origin is 403 with a valid token and with a bad token; nothing changes", async () => {
    const id = await seedEmailList();
    const token = await tokenFor(id);
    expect((await post(id, token, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(id, "garbage", { Origin: "https://evil.example" })).status).toBe(403);
    expect(await delivery(id)).toBe("email");
  });

  it("Origin null with the token of another list is 400 and changes nothing", async () => {
    const id = await seedEmailList();
    const other = await seedEmailList();
    const res = await post(id, await tokenFor(other), { Origin: "null" });
    expect(res.status).toBe(400);
    expect(await delivery(id)).toBe("email");
    expect(await delivery(other)).toBe("email");
  });

  it("GET with a valid token changes nothing", async () => {
    const id = await seedEmailList();
    const res = await call("GET", `/v1/unsubscribe?list=${id}&token=${await tokenFor(id)}`, { headers: { Origin: "null" } });
    expect(res.status).toBe(200);
    expect(await delivery(id)).toBe("email");
  });

  it("one-click receiver: POST to the link URL with body List-Unsubscribe=One-Click sets poll", async () => {
    const id = await seedEmailList();
    const token = await tokenFor(id);
    const res = await call("POST", `/v1/unsubscribe?list=${id}&token=${token}`, {
      rawBody: "List-Unsubscribe=One-Click",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(200);
    expect(await delivery(id)).toBe("poll");
  });

  it("one-click receiver: a bad token in the URL is 400 and changes nothing", async () => {
    const id = await seedEmailList();
    const res = await call("POST", `/v1/unsubscribe?list=${id}&token=garbage`, {
      rawBody: "List-Unsubscribe=One-Click",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(400);
    expect(await delivery(id)).toBe("email");
  });

  it("one-click POST to the header URL sets poll (item 6: List-Unsubscribe from a real alert mail)", async () => {
    // A real alert mail: one due row on the list, the ingest cron's mail pass, the env fake mailer.
    const id = await seedEmailList();
    const now = new Date(Date.UTC(2046, 4, 9, 7, 0, 0));
    const adv = await seedAdvisory({ component: uid("comp139u") });
    await insertDelivery({ watchlist_id: id, advisory_id: adv.id, cursor: adv.cursor, status: "pending", next_at: new Date(now.getTime() - 1000).toISOString() });
    await sendAlertEmails(env as unknown as Env, now, { sleep: async () => {} });
    const keyRow = await env.DB.prepare("SELECT k.email FROM api_keys k JOIN watchlists w ON w.key_id = k.id WHERE w.id = ?").bind(id).first<{ email: string }>();
    const box = await readFakeOutbox(env.CURSORS, keyRow!.email);
    expect(box).toHaveLength(1);
    const headers = box[0].headers ?? {};
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const m = /^<([^>]+)>$/.exec(headers["List-Unsubscribe"] ?? "");
    expect(m).not.toBeNull();
    const url = new URL(m![1]);
    // The header and the body link are one URL from one builder.
    expect(box[0].text).toContain(`Stop these emails: ${url.toString()}`);
    expect(url.pathname).toBe("/v1/unsubscribe");
    expect(url.searchParams.get("list")).toBe(id);
    expect(await delivery(id)).toBe("email");
    // What a mail client does on one-click (RFC 8058): POST the URL, this body, no Origin.
    const res = await call("POST", `${url.pathname}${url.search}`, {
      rawBody: "List-Unsubscribe=One-Click",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(200);
    expect(await delivery(id)).toBe("poll");
  });
});
