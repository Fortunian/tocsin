import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { sendAlertEmails } from "../../src/mail/alerts";
import { readFakeOutbox } from "../../src/mail/fake";
import { enqueueDeliveries } from "../../src/queue/enqueue";
import alertsSource from "../../src/mail/alerts.ts?raw";
import alertTextSource from "../../src/mail/alert-text.ts?raw";
import alertCapsSource from "../../src/mail/alert-caps.ts?raw";
import unsubscribeTokenSource from "../../src/mail/unsubscribe-token.ts?raw";
import { FakeQueue, envWith, uid } from "../queue/helpers.tcs-11";
import { seedAdvisory } from "../watch/helpers.tcs-37";

// TCS-126 budget: the PR suite makes 0 calls to the mail vendor. The api
// project binds MAIL_TRANSPORT=fake (vitest.config.ts), so getMailer() answers
// the fake, and the alert pass must reach the vendor only through that seam.

const VENDOR_HOSTS = ["api.resend.com", "api.mailchannels.net"];

function urlOf(input: unknown): string {
  return input instanceof Request ? input.url : String(input);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("alert mail budget", () => {
  it("a full enqueue + sendAlertEmails run mails through the fake and makes 0 fetch calls (0 to a mail vendor)", async () => {
    const keyId = uid("key_tcs126b");
    const email = `${keyId}@inbox.example.test`;
    const ts = new Date().toISOString();
    await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
      .bind(keyId, `hash-fixture-${keyId}`, email, ts, ts)
      .run();
    const comp = uid("comp126b");
    const list = uid("wl_tcs126b");
    const filter = { ecosystems: [], components: [comp], runtimes: {}, min_severity: null, exploited_only: false };
    await env.DB.prepare(
      "INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, created_at) VALUES (?, ?, 'tcs126b', ?, 0, 'email', ?)",
    )
      .bind(list, keyId, JSON.stringify(filter), ts)
      .run();
    await seedAdvisory({ component: comp, label: "critical" });
    await seedAdvisory({ component: comp });

    const spy = vi.spyOn(globalThis, "fetch");
    await enqueueDeliveries(envWith(new FakeQueue()), new Date());
    const sum = await sendAlertEmails(env as unknown as Env, new Date());

    // The run did send: one mail with two advisories, through the fake outbox.
    expect(sum.emails).toBeGreaterThanOrEqual(1);
    const mails = await readFakeOutbox(env.CURSORS, email);
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe('Tocsin: 2 new advisories for "tcs126b", worst: critical');
    for (const host of VENDOR_HOSTS) expect(spy.mock.calls.filter((c) => urlOf(c[0]).includes(host))).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("the alert modules hold no vendor URL and no fetch; alerts.ts takes its mailer from the seam (src/mail/send.ts) only", () => {
    const sources = { alertsSource, alertTextSource, alertCapsSource, unsubscribeTokenSource };
    for (const [name, src] of Object.entries(sources)) {
      for (const host of VENDOR_HOSTS) expect(src, name).not.toContain(host);
      expect(src, name).not.toMatch(/\bfetch\s*\(/);
      expect(src, name).not.toMatch(/from\s+["']\.\/(resend|fake)["']/);
    }
    // The value imports from the seam: getMailer (the mailer) and
    // providerSignsDkim (a pure provider-name check). No adapter class.
    const m = /import\s*\{([^}]*)\}\s*from\s*["']\.\/send["']/.exec(alertsSource);
    expect(m).not.toBeNull();
    const values = m![1]
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith("type "));
    expect(values.sort()).toEqual(["getMailer", "providerSignsDkim"]);
    expect(alertsSource).not.toMatch(/ResendMailer|MailChannelsMailer|FakeMailer/);
  });
});
