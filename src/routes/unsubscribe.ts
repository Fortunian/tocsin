import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  renderUnsubscribeBadLinkPage,
  renderUnsubscribeConfirmPage,
  renderUnsubscribeDonePage,
  renderUnsubscribeUnavailablePage,
} from "../../site/unsubscribe";
import type { Env } from "../env";
import { jsonUtf8 } from "../lib/http";
import { getSettingInt } from "../lib/settings";
import { loadUnsubscribeKey, verifyUnsubscribeToken } from "../mail/unsubscribe-token";
import { FALLBACK_MAX_BODY_BYTES } from "./keys";

// TCS-126: the unsubscribe link of an alert mail (src/mail/alert-text.ts).
// GET /v1/unsubscribe?list=&token= shows a Confirm page and writes nothing, so
// a mail scanner that opens the link changes nothing. POST (the Confirm form,
// or JSON {list, token} from an agent) sets the list to delivery "poll".
// No API key: the signed token (src/mail/unsubscribe-token.ts) is the proof.

const NO_STORE = { "Cache-Control": "no-store" };
// The same headers as the mailed key link (src/routes/keys.ts PAGE_HEADERS):
// never cached, framed or indexed, and the token never leaves in a Referer.
const PAGE_HEADERS = {
  ...NO_STORE,
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'; form-action 'self'",
  "X-Robots-Tag": "noindex",
};
const BAD_LINK = { error: "list and token must be the values from the unsubscribe link of the alert email" };
const UNAVAILABLE = { error: "unsubscribe is not available right now" };

// Primary-key write. The delivery guard makes it a no-op for a list that is
// already off email (poll or webhook), so a repeat POST changes nothing.
export const UNSUBSCRIBE_SQL = `UPDATE watchlists SET delivery = 'poll', webhook_url = NULL, webhook_secret = NULL, webhook_secret_enc = NULL
  WHERE id = ? AND delivery = 'email'`;

type Ctx = Context<{ Bindings: Env }>;
type Check = "ok" | "bad" | "unavailable";

async function check(env: Env, list: string, token: string): Promise<Check> {
  if (!list || !token) return "bad";
  const key = await loadUnsubscribeKey(env, "unsubscribe");
  if (!key) return "unavailable";
  return (await verifyUnsubscribeToken(key, list, token)) ? "ok" : "bad";
}

// A browser sends Origin on a form post; a cross-site one is refused before
// the token is checked. A client with no Origin header (an agent) passes.
function crossOrigin(c: Ctx): boolean {
  const origin = c.req.header("Origin");
  return origin !== undefined && origin !== new URL(c.req.url).origin;
}

async function readBody(c: Ctx): Promise<{ list: string; token: string; form: boolean } | null> {
  const type = c.req.header("Content-Type") ?? "";
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  if (type.startsWith("application/x-www-form-urlencoded")) {
    const body = await c.req.parseBody();
    return { list: str(body["list"]), token: str(body["token"]), form: true };
  }
  try {
    const body: unknown = await c.req.json();
    const o = body !== null && typeof body === "object" ? (body as { list?: unknown; token?: unknown }) : {};
    return { list: str(o.list), token: str(o.token), form: false };
  } catch {
    return null;
  }
}

// Same body cap as the key confirm form (settings row keys.max_body_bytes).
async function capBody(c: Ctx, next: () => Promise<void>) {
  const maxSize = await getSettingInt(c.env.DB, "keys.max_body_bytes", FALLBACK_MAX_BODY_BYTES);
  return bodyLimit({ maxSize, onError: (c) => jsonUtf8(c, { error: `body over ${maxSize} bytes` }, 413, NO_STORE) })(c, next);
}

const unsubscribe = new Hono<{ Bindings: Env }>();

unsubscribe.get("/", async (c) => {
  const list = c.req.query("list") ?? "";
  const token = c.req.query("token") ?? "";
  const result = await check(c.env, list, token);
  if (result === "unavailable") return c.html(renderUnsubscribeUnavailablePage(), 503, PAGE_HEADERS);
  if (result === "bad") return c.html(renderUnsubscribeBadLinkPage(), 400, PAGE_HEADERS);
  return c.html(renderUnsubscribeConfirmPage(list, token), 200, PAGE_HEADERS);
});

unsubscribe.post("/", capBody, async (c) => {
  if (crossOrigin(c)) return jsonUtf8(c, { error: "cross-origin unsubscribe is not allowed" }, 403, NO_STORE);
  const input = await readBody(c);
  if (!input) return jsonUtf8(c, BAD_LINK, 400, NO_STORE);
  const result = await check(c.env, input.list, input.token);
  if (result !== "ok") {
    if (input.form) {
      return result === "bad"
        ? c.html(renderUnsubscribeBadLinkPage(), 400, PAGE_HEADERS)
        : c.html(renderUnsubscribeUnavailablePage(), 503, PAGE_HEADERS);
    }
    return result === "bad" ? jsonUtf8(c, BAD_LINK, 400, NO_STORE) : jsonUtf8(c, UNAVAILABLE, 503, NO_STORE);
  }
  await c.env.DB.prepare(UNSUBSCRIBE_SQL).bind(input.list).run();
  if (input.form) return c.html(renderUnsubscribeDonePage(), 200, PAGE_HEADERS);
  return jsonUtf8(c, { id: input.list, delivery: "poll" }, 200, NO_STORE);
});

export default unsubscribe;
