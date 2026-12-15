import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeMailer, readFakeOutbox } from "../../src/mail/fake";
import { ResendMailer } from "../../src/mail/resend";
import { MailChannelsMailer, MailSendError, classifyMailError, getMailer } from "../../src/mail/send";

// TCS-139 T4: the mail seam carries optional headers, an idempotency key and a
// fetch timeout, and classifies a provider error. No network: fetch is stubbed.

const KEY = "key-fixture-139";
const MSG = { to: "u@example.test", from: "alerts@tocsin.sh", subject: "Tocsin alert", text: "body" };
const HEADERS = {
  "List-Unsubscribe": "<https://tocsin.sh/v1/unsubscribe?list=w1&token=t1>",
  "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
};
const IDEM = "a".repeat(64);

function stubFetch(...answers: Response[]) {
  const seen: { url: string; init: RequestInit }[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    seen.push({ url: String(input), init: init ?? {} });
    return answers.shift() ?? new Response("{}", { status: 200 });
  });
  return { seen, spy };
}

afterEach(() => vi.restoreAllMocks());

describe("ResendMailer (TCS-139)", () => {
  it("Resend sends Idempotency-Key and the headers reach the Resend body", async () => {
    const { seen, spy } = stubFetch(new Response(JSON.stringify({ id: "x" }), { status: 200 }));
    await new ResendMailer(KEY).send({ ...MSG, headers: HEADERS, idempotencyKey: IDEM });
    expect(spy).toHaveBeenCalledTimes(1);
    const h = new Headers(seen[0].init.headers);
    expect(h.get("Idempotency-Key")).toBe(IDEM);
    const body = JSON.parse(String(seen[0].init.body));
    expect(body).toEqual({ from: MSG.from, to: [MSG.to], subject: MSG.subject, text: MSG.text, headers: HEADERS });
    expect(body).not.toHaveProperty("idempotencyKey");
  });

  it("without headers, key or timeout the request equals today's (no Idempotency-Key, no headers field, no signal)", async () => {
    const { seen } = stubFetch(new Response("{}", { status: 200 }));
    await new ResendMailer(KEY).send(MSG);
    const h = new Headers(seen[0].init.headers);
    expect(h.has("Idempotency-Key")).toBe(false);
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ from: MSG.from, to: [MSG.to], subject: MSG.subject, text: MSG.text });
    expect(seen[0].init.signal).toBeUndefined();
  });

  it("fetch gets an AbortSignal when getMailer is given timeoutMs", async () => {
    const { seen } = stubFetch(new Response("{}", { status: 200 }));
    const m = getMailer({ ...env, MAIL_TRANSPORT: undefined, RESEND_API_KEY: KEY }, "resend", null, { timeoutMs: 10_000 });
    expect(m).toBeInstanceOf(ResendMailer);
    await m!.send(MSG);
    expect(seen[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0].init.signal!.aborted).toBe(false);
  });

  it("an error answer carries the JSON name as code, and the message still holds no name", async () => {
    stubFetch(new Response(JSON.stringify({ statusCode: 409, message: "Same key, other payload.", name: "invalid_idempotent_request" }), { status: 409 }));
    const err = (await new ResendMailer(KEY).send({ ...MSG, idempotencyKey: IDEM }).catch((e: unknown) => e)) as MailSendError;
    expect(err).toBeInstanceOf(MailSendError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("invalid_idempotent_request");
    expect(err.message).not.toContain("invalid_idempotent_request");
    expect(classifyMailError(err)).toBe("already_sent");
  });
});

describe("MailChannelsMailer (TCS-139)", () => {
  it("sends headers in the body and an AbortSignal; no idempotency key (A4)", async () => {
    const { seen } = stubFetch(new Response("", { status: 202 }));
    const m = getMailer({ ...env, MAIL_TRANSPORT: undefined, MAILCHANNELS_API_KEY: KEY }, "mailchannels", null, { timeoutMs: 5_000 });
    expect(m).toBeInstanceOf(MailChannelsMailer);
    await m!.send({ ...MSG, headers: HEADERS, idempotencyKey: IDEM });
    const body = JSON.parse(String(seen[0].init.body));
    expect(body.headers).toEqual(HEADERS);
    expect(new Headers(seen[0].init.headers).has("Idempotency-Key")).toBe(false);
    expect(JSON.stringify(body)).not.toContain(IDEM);
    expect(seen[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("without headers or timeout the body has no headers field and no signal", async () => {
    const { seen } = stubFetch(new Response("", { status: 202 }));
    await new MailChannelsMailer(KEY).send(MSG);
    expect(JSON.parse(String(seen[0].init.body))).not.toHaveProperty("headers");
    expect(seen[0].init.signal).toBeUndefined();
  });
});

describe("classifyMailError decision table", () => {
  const named = (name: string) => Object.assign(new Error(name), { name });
  const cases: [string, unknown, string][] = [
    ["429", new MailSendError(429), "transient"],
    ["500", new MailSendError(500), "transient"],
    ["502", new MailSendError(502), "transient"],
    ["503", new MailSendError(503), "transient"],
    ["409 concurrent_idempotent_requests", new MailSendError(409, "", "concurrent_idempotent_requests"), "transient"],
    ["409 invalid_idempotent_request", new MailSendError(409, "", "invalid_idempotent_request"), "already_sent"],
    ["409 other name", new MailSendError(409, "", "other"), "rejected"],
    ["409 no name", new MailSendError(409), "rejected"],
    ["400", new MailSendError(400), "rejected"],
    ["401", new MailSendError(401), "rejected"],
    ["403", new MailSendError(403), "rejected"],
    ["422", new MailSendError(422, "", "validation_error"), "rejected"],
    ["AbortError", named("AbortError"), "ambiguous"],
    ["TimeoutError", named("TimeoutError"), "ambiguous"],
    ["TypeError (network)", new TypeError("fetch failed"), "ambiguous"],
  ];
  it.each(cases)("%s", (_label, err, want) => {
    expect(classifyMailError(err)).toBe(want);
  });
});

describe("FakeMailer (TCS-139)", () => {
  it("records headers and idempotencyKey", async () => {
    const to = `seam-${crypto.randomUUID()}@example.test`;
    await new FakeMailer(env.CURSORS).send({ ...MSG, to, headers: HEADERS, idempotencyKey: IDEM });
    const box = await readFakeOutbox(env.CURSORS, to);
    expect(box).toHaveLength(1);
    expect(box[0].headers).toEqual(HEADERS);
    expect(box[0].idempotencyKey).toBe(IDEM);
  });

  it("same key twice -> 1 outbox entry, and the second send resolves", async () => {
    const to = `seam-${crypto.randomUUID()}@example.test`;
    const key = crypto.randomUUID();
    const m = new FakeMailer(env.CURSORS);
    await m.send({ ...MSG, to, idempotencyKey: key });
    await expect(m.send({ ...MSG, to, idempotencyKey: key })).resolves.toBeUndefined();
    expect(await readFakeOutbox(env.CURSORS, to)).toHaveLength(1);
    // Another key, and no key, still append.
    await m.send({ ...MSG, to, idempotencyKey: crypto.randomUUID() });
    await m.send({ ...MSG, to });
    await m.send({ ...MSG, to });
    expect(await readFakeOutbox(env.CURSORS, to)).toHaveLength(4);
  });

  it("same key, other payload -> 409 invalid_idempotent_request (like Resend), no new outbox entry", async () => {
    const to = `seam-${crypto.randomUUID()}@example.test`;
    const key = crypto.randomUUID();
    const m = new FakeMailer(env.CURSORS);
    await m.send({ ...MSG, to, idempotencyKey: key });
    const err = (await m.send({ ...MSG, to, text: `${MSG.text}\nother`, idempotencyKey: key }).catch((e: unknown) => e)) as MailSendError;
    expect(err).toBeInstanceOf(MailSendError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("invalid_idempotent_request");
    expect(await readFakeOutbox(env.CURSORS, to)).toHaveLength(1);
  });

  it("a send the fake fails does not burn the key", async () => {
    const to = `seam-${crypto.randomUUID()}@example.test`;
    const key = crypto.randomUUID();
    const m = new FakeMailer(env.CURSORS);
    await expect(m.send({ ...MSG, to, from: "fail@fake.test", idempotencyKey: key })).rejects.toBeInstanceOf(MailSendError);
    await m.send({ ...MSG, to, idempotencyKey: key });
    expect(await readFakeOutbox(env.CURSORS, to)).toHaveLength(1);
  });
});
