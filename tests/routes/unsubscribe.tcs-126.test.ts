import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { importUnsubscribeKey, unsubscribeToken } from "../../src/mail/unsubscribe-token";
import { call, newKey } from "./keys-helpers.tcs-8";

// TCS-126: the unsubscribe link of an alert mail, through the production entry
// point. GET shows a Confirm page and writes nothing (a mail scanner that opens
// the link changes nothing). Only the POST sets the list to delivery "poll".

const ORIGIN = "https://tocsin.test";

async function tokenFor(listId: string): Promise<string> {
  const key = await importUnsubscribeKey(env.WEBHOOK_KEK as string);
  return unsubscribeToken(key, listId);
}

async function newList(delivery: "email" | "webhook" = "email"): Promise<string> {
  const { key } = await newKey();
  const body = delivery === "email" ? { name: "mail me", delivery } : { name: "hooks", delivery, webhook_url: "https://hooks.example.test/x" };
  const res = await call("POST", "/v1/watchlists", { key, body });
  if (res.status !== 201) throw new Error(`POST /v1/watchlists answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

async function deliveryOf(id: string): Promise<string | undefined> {
  const r = await env.DB.prepare("SELECT delivery FROM watchlists WHERE id = ?").bind(id).first<{ delivery: string }>();
  return r?.delivery;
}

function openLink(list: string, token: string): Promise<Response> {
  return call("GET", `/v1/unsubscribe?list=${encodeURIComponent(list)}&token=${encodeURIComponent(token)}`);
}

function postForm(list: string, token: string, headers: Record<string, string> = { Origin: ORIGIN }): Promise<Response> {
  return call("POST", "/v1/unsubscribe", {
    rawBody: new URLSearchParams({ list, token }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
  });
}

// One changed hex digit at the end of the MAC.
function flipLastDigit(token: string): string {
  const last = token.slice(-1);
  return token.slice(0, -1) + (last === "0" ? "1" : "0");
}

describe("unsubscribe link", () => {
  it("GET with a valid token shows a Confirm form and changes nothing", async () => {
    const id = await newList();
    const token = await tokenFor(id);
    const res = await openLink(id, token);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/text\/html/);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    const html = await res.text();
    expect(html).toContain('<form method="post" action="/v1/unsubscribe">');
    expect(html).toContain(`name="list" value="${id}"`);
    expect(html).toContain(`name="token" value="${token}"`);
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    // A second open still writes nothing.
    await openLink(id, token);
    expect(await deliveryOf(id)).toBe("email");
  });

  it("POST of the Confirm form sets the list to poll; a second POST answers the same page", async () => {
    const id = await newList();
    const token = await tokenFor(id);
    const res = await postForm(id, token);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Email alerts are off");
    expect(await env.DB.prepare("SELECT delivery, webhook_url, webhook_secret, webhook_secret_enc FROM watchlists WHERE id = ?").bind(id).first()).toEqual({
      delivery: "poll",
      webhook_url: null,
      webhook_secret: null,
      webhook_secret_enc: null,
    });

    const again = await postForm(id, token);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(html);
    expect(await deliveryOf(id)).toBe("poll");
  });

  it("POST JSON (an agent, no Origin) answers {id, delivery: poll}", async () => {
    const id = await newList();
    const res = await call("POST", "/v1/unsubscribe", { body: { list: id, token: await tokenFor(id) } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, delivery: "poll" });
    expect(await deliveryOf(id)).toBe("poll");
  });

  it("a bad token answers 400 on GET and POST and changes nothing", async () => {
    const id = await newList();
    const other = await newList();
    const good = await tokenFor(id);
    const bad = [flipLastDigit(good), await tokenFor(other), "v1.zz", "", good.toUpperCase()];
    for (const token of bad) {
      const get = await openLink(id, token);
      expect(get.status, `GET ${token}`).toBe(400);
      expect(await get.text()).not.toContain("<form");
      const form = await postForm(id, token);
      expect(form.status, `POST form ${token}`).toBe(400);
      const json = await call("POST", "/v1/unsubscribe", { body: { list: id, token } });
      expect(json.status, `POST json ${token}`).toBe(400);
    }
    // A body that is not JSON.
    expect((await call("POST", "/v1/unsubscribe", { rawBody: "{not json" })).status).toBe(400);
    // Missing list id.
    expect((await call("GET", `/v1/unsubscribe?token=${good}`)).status).toBe(400);
    expect(await deliveryOf(id)).toBe("email");
    expect(await deliveryOf(other)).toBe("email");
  });

  it("a cross-origin form POST answers 403 and changes nothing", async () => {
    const id = await newList();
    const res = await postForm(id, await tokenFor(id), { Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(await deliveryOf(id)).toBe("email");
  });

  it("a valid token of a list that is not on email answers the done page and does not touch the list", async () => {
    const id = await newList("webhook");
    const res = await postForm(id, await tokenFor(id));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Email alerts are off");
    expect(await deliveryOf(id)).toBe("webhook");
  });
});
