import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { renderUnsubscribeBadLinkPage, renderUnsubscribeConfirmPage, renderUnsubscribedPage } from "../../site/unsubscribe";
import type { Env } from "../env";
import { jsonUtf8 } from "../lib/http";
import { getSettingInt } from "../lib/settings";
import { loadUnsubscribeKey, verifyUnsubscribeToken } from "../mail/unsubscribe-token";

// TCS-126: the unsubscribe link of an alert mail. GET writes nothing (a mail
// scanner that opens the link changes no list); the form POST sets the list
// to poll with one UPDATE by primary key.

type Ctx = Context<{ Bindings: Env }>;
const PAGE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'; form-action 'self'",
  "X-Robots-Tag": "noindex",
};
// Code fallback only; the live value is the settings row keys.max_body_bytes.
const FALLBACK_MAX_BODY_BYTES = 4096;
const LIST_RE = /^[A-Za-z0-9_-]{1,128}$/;

const unsubscribe = new Hono<{ Bindings: Env }>();

async function valid(c: Ctx, list: string, token: string): Promise<boolean | null> {
  if (!LIST_RE.test(list)) return false;
  const key = await loadUnsubscribeKey(c.env, "unsubscribe");
  if (!key) return null;
  return verifyUnsubscribeToken(key, list, token);
}

function crossOrigin(c: Ctx): boolean {
  const origin = c.req.header("Origin");
  return origin !== undefined && origin !== new URL(c.req.url).origin;
}

unsubscribe.get("/", async (c) => {
  const list = c.req.query("list") ?? "";
  const token = c.req.query("token") ?? "";
  const ok = await valid(c, list, token);
  if (ok === null) return jsonUtf8(c, { error: "unsubscribe is not configured" }, 503, PAGE_HEADERS);
  if (!ok) return c.html(renderUnsubscribeBadLinkPage(), 400, PAGE_HEADERS);
  return c.html(renderUnsubscribeConfirmPage(list, token), 200, PAGE_HEADERS);
});

unsubscribe.post(
  "/",
  async (c, next) => {
    const max = await getSettingInt(c.env.DB, "keys.max_body_bytes", FALLBACK_MAX_BODY_BYTES);
    return bodyLimit({ maxSize: max, onError: (cc) => jsonUtf8(cc, { error: "body too large" }, 413, PAGE_HEADERS) })(c, next);
  },
  async (c) => {
    if (crossOrigin(c)) return jsonUtf8(c, { error: "cross-origin unsubscribe is not allowed" }, 403, PAGE_HEADERS);
    let list = "";
    let token = "";
    try {
      const form = await c.req.parseBody();
      list = typeof form.list === "string" ? form.list : "";
      token = typeof form.token === "string" ? form.token : "";
    } catch {
      return c.html(renderUnsubscribeBadLinkPage(), 400, PAGE_HEADERS);
    }
    const ok = await valid(c, list, token);
    if (ok === null) return jsonUtf8(c, { error: "unsubscribe is not configured" }, 503, PAGE_HEADERS);
    if (!ok) return c.html(renderUnsubscribeBadLinkPage(), 400, PAGE_HEADERS);
    await c.env.DB.prepare("UPDATE watchlists SET delivery = 'poll' WHERE id = ? AND delivery = 'email'").bind(list).run();
    return c.html(renderUnsubscribedPage(), 200, PAGE_HEADERS);
  },
);

export default unsubscribe;
