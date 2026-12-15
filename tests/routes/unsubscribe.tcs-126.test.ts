import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { importUnsubscribeKey, unsubscribeToken } from "../../src/mail/unsubscribe-token";
import { call } from "./keys-helpers.tcs-8";

// TCS-126: the unsubscribe link of an alert mail. GET shows a confirm page and
// writes nothing; the form POST sets the list to poll. Production entry point.

function uid(p: string): string {
  return `${p}_${crypto.randomUUID().replace(/-/g, "")}`;
}

async function seedEmailList(): Promise<string> {
  const keyId = uid("key_tcs126u");
  const ts = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
    .bind(keyId, `hash-fixture-${keyId}`, `${keyId}@example.test`, ts, ts)
    .run();
  const id = uid("wl_tcs126u");
  await env.DB.prepare(
    `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
     VALUES (?, ?, 'tcs126u', '{}', 0, 'email', NULL, NULL, ?)`,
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

describe("TCS-126 unsubscribe link", () => {
  it("GET with a valid token shows the confirm form and changes nothing", async () => {
    const id = await seedEmailList();
    const token = await tokenFor(id);
    const res = await call("GET", `/v1/unsubscribe?list=${id}&token=${token}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<form method="post" action="/v1/unsubscribe"');
    expect(html).toContain(token);
    expect(await delivery(id)).toBe("email");
  });

  it("POST sets the list to poll; a second POST shows the same page", async () => {
    const id = await seedEmailList();
    const token = await tokenFor(id);
    const first = await post(id, token);
    expect(first.status).toBe(200);
    const page1 = await first.text();
    expect(page1).toContain("Unsubscribed");
    expect(await delivery(id)).toBe("poll");
    const second = await post(id, token);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(page1);
    expect(await delivery(id)).toBe("poll");
  });

  it("a bad token is 400 and changes nothing", async () => {
    const id = await seedEmailList();
    const other = await seedEmailList();
    const token = await tokenFor(id);
    const flipped = token.slice(0, -1) + (token.endsWith("0") ? "1" : "0");
    expect((await call("GET", `/v1/unsubscribe?list=${id}&token=${flipped}`)).status).toBe(400);
    expect((await post(id, flipped)).status).toBe(400);
    expect((await post(other, token)).status).toBe(400);
    expect((await post(id, "garbage")).status).toBe(400);
    expect(await delivery(id)).toBe("email");
    expect(await delivery(other)).toBe("email");
  });

  it("a cross-origin POST is 403 and changes nothing", async () => {
    const id = await seedEmailList();
    const res = await post(id, await tokenFor(id), { Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(await delivery(id)).toBe("email");
  });
});
