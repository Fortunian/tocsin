import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { readFakeOutbox } from "../../src/mail/fake";
import { FakeQueue, uid } from "../queue/helpers.tcs-11";
import { cron, seedAdvisory } from "../watch/helpers.tcs-37";
import { call, newKey } from "./keys-helpers.tcs-8";

// TCS-126: delivery "email" through the production routes POST and PATCH
// /v1/watchlists. The recipient is always the confirmed email of the key, so
// any address field in the body is refused.

const URL_OK = "https://hooks.example.test/x";

async function row(id: string) {
  return env.DB.prepare("SELECT delivery, webhook_url, webhook_secret, webhook_secret_enc FROM watchlists WHERE id = ?")
    .bind(id)
    .first<{ delivery: string; webhook_url: string | null; webhook_secret: string | null; webhook_secret_enc: string | null }>();
}

const CLEAN_EMAIL = { delivery: "email", webhook_url: null, webhook_secret: null, webhook_secret_enc: null };

async function errorOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

describe("watch list delivery email", () => {
  it("POST /v1/watchlists with delivery email answers 201 delivery email, no URL and no secret", async () => {
    const { key } = await newKey();
    const res = await call("POST", "/v1/watchlists", { key, body: { name: "mail me", delivery: "email" } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.delivery).toBe("email");
    expect(body).not.toHaveProperty("webhook_secret");
    expect(await row(body.id as string)).toEqual(CLEAN_EMAIL);

    const list = (await (await call("GET", `/v1/watchlists/${body.id as string}`, { key })).json()) as Record<string, unknown>;
    expect(list).toMatchObject({ id: body.id, delivery: "email", webhook_url: null });
  });

  it("PATCH webhook -> email answers 200 and clears the URL and both secret columns", async () => {
    const { key } = await newKey();
    const created = await call("POST", "/v1/watchlists", { key, body: { name: "hooks", delivery: "webhook", webhook_url: URL_OK } });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    expect((await row(id))?.webhook_secret_enc).not.toBeNull();

    const res = await call("PATCH", `/v1/watchlists/${id}`, { key, body: { delivery: "email" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, delivery: "email", webhook_url: null });
    expect(await row(id)).toEqual(CLEAN_EMAIL);
  });

  it("refuses any other recipient address with 400, on POST and PATCH, and changes nothing", async () => {
    const { key } = await newKey();
    const created = await call("POST", "/v1/watchlists", { key, body: { name: "poll list" } });
    const id = ((await created.json()) as { id: string }).id;
    for (const field of ["email", "email_to", "to", "address"]) {
      const post = await call("POST", "/v1/watchlists", { key, body: { name: "x", delivery: "email", [field]: "x@y.z" } });
      expect(post.status, `POST ${field}`).toBe(400);
      expect(await errorOf(post)).toBe("email delivery goes to the confirmed email of the API key; no other address is accepted");
      const patch = await call("PATCH", `/v1/watchlists/${id}`, { key, body: { delivery: "email", [field]: "other@example.com" } });
      expect(patch.status, `PATCH ${field}`).toBe(400);
    }
    expect((await row(id))?.delivery).toBe("poll");
  });

  it("refuses webhook_url with delivery email (400) and names the three modes for an unknown one", async () => {
    const { key } = await newKey();
    const res = await call("POST", "/v1/watchlists", { key, body: { name: "x", delivery: "email", webhook_url: URL_OK } });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("webhook_url is only for delivery webhook");

    for (const delivery of ["Email", "sms", "e-mail"]) {
      const bad = await call("POST", "/v1/watchlists", { key, body: { name: "x", delivery } });
      expect(bad.status, delivery).toBe(400);
      expect(await errorOf(bad)).toBe("delivery must be poll, webhook or email");
    }
  });

  it("an address field is refused with every mode, so it is never silently dropped", async () => {
    const { key } = await newKey();
    const res = await call("POST", "/v1/watchlists", { key, body: { name: "x", email: "x@y.z" } });
    expect(res.status).toBe(400);
  });

  it("email delivery is free: it is allowed when the plan has webhooks off", async () => {
    const { key } = await newKey();
    await env.DB.prepare("UPDATE plans SET webhooks = 0 WHERE id = 'free'").run();
    try {
      const res = await call("POST", "/v1/watchlists", { key, body: { name: "free mail", delivery: "email" } });
      expect(res.status).toBe(201);
    } finally {
      await env.DB.prepare("UPDATE plans SET webhooks = 1 WHERE id = 'free'").run();
    }
  });

  it("PATCH to email on another key's list answers 404 and changes nothing", async () => {
    const owner = await newKey();
    const other = await newKey();
    const id = ((await (await call("POST", "/v1/watchlists", { key: owner.key, body: { name: "p" } })).json()) as { id: string }).id;
    const res = await call("PATCH", `/v1/watchlists/${id}`, { key: other.key, body: { delivery: "email" } });
    expect(res.status).toBe(404);
    expect((await row(id))?.delivery).toBe("poll");
  });

  it("entry point: a list set to email through PATCH is mailed to the key's confirmed email by the next cron tick", async () => {
    const { key, email } = await newKey();
    const comp = uid("comp126");
    const created = await call("POST", "/v1/watchlists", { key, body: { name: "via patch", components: [comp] } });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    expect((await call("PATCH", `/v1/watchlists/${id}`, { key, body: { delivery: "email" } })).status).toBe(200);
    const adv = await seedAdvisory({ component: comp });
    const before = (await readFakeOutbox(env.CURSORS, email)).length;

    await cron(new FakeQueue());

    const mails = (await readFakeOutbox(env.CURSORS, email)).slice(before);
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe('Tocsin: 1 new advisory for "via patch", worst: high');
    expect(mails[0].text).toContain(`source: https://example.com/fixture/${adv.id}`);
    const row = await env.DB.prepare("SELECT status FROM deliveries WHERE watchlist_id = ? AND advisory_id = ?").bind(id, adv.id).first<{ status: string }>();
    expect(row?.status).toBe("delivered");
  });
});
