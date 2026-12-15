import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { sendAlertEmails } from "../../src/mail/alerts";
import { FakeMailer, readFakeOutbox } from "../../src/mail/fake";
import { getMailer } from "../../src/mail/send";
import { enqueueDeliveries } from "../../src/queue/enqueue";
import { FakeQueue, envWith, uid } from "../queue/helpers.tcs-11";
import { seedAdvisory } from "../watch/helpers.tcs-37";
import alertsSource from "../../src/mail/alerts.ts?raw";

// TCS-126 budget (BH-7563 rule 6): an alert mail pass under the test binding
// makes 0 network calls to any mail vendor. vitest.config.ts binds
// MAIL_TRANSPORT=fake, so getMailer answers the KV fake.

const urlOf = (c: unknown[]) => String(c[0] instanceof Request ? c[0].url : c[0]);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("mail seam budget (TCS-126)", () => {
  it("B1: getMailer answers the fake for every provider, even with vendor keys set", () => {
    expect(env.MAIL_TRANSPORT).toBe("fake");
    const keys = { ...env, RESEND_API_KEY: "re-fixture", MAILCHANNELS_API_KEY: "mc-fixture" };
    expect(getMailer(keys, "resend")).toBeInstanceOf(FakeMailer);
    expect(getMailer(keys, "mailchannels")).toBeInstanceOf(FakeMailer);
  });

  it("B2: a full enqueue plus alert mail pass sends 1 mail to the fake and makes 0 fetch calls", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const id = uid("key_tcs126b");
    const email = `${id}@inbox.example.test`;
    const ts = new Date().toISOString();
    await env.DB.prepare("INSERT INTO api_keys (id, key_hash, plan, email, created_at, last_used_at) VALUES (?, ?, 'free', ?, ?, ?)")
      .bind(id, `hash-fixture-${id}`, email, ts, ts)
      .run();
    const comp = uid("comp126b");
    const filter = { ecosystems: [], components: [comp], runtimes: {}, min_severity: null, exploited_only: false };
    await env.DB.prepare(
      `INSERT INTO watchlists (id, key_id, name, filter_json, cursor, delivery, webhook_url, webhook_secret, created_at)
       VALUES (?, ?, 'tcs126b', ?, 0, 'email', NULL, NULL, ?)`,
    )
      .bind(uid("wl_tcs126b"), id, JSON.stringify(filter), ts)
      .run();
    await seedAdvisory({ component: comp });
    await enqueueDeliveries(envWith(new FakeQueue()), new Date());
    await sendAlertEmails(env as unknown as Env, new Date());
    expect(await readFakeOutbox(env.CURSORS, email)).toHaveLength(1);
    expect(spy.mock.calls.filter((c) => /resend\.com|mailchannels/.test(urlOf(c)))).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("B3: src/mail/alerts.ts holds no vendor URL and reaches mail only through the seam", () => {
    expect(alertsSource).not.toMatch(/resend\.com|mailchannels\.net/);
    expect(alertsSource).not.toMatch(/from\s+"\.\/resend"|from\s+"\.\/fake"/);
    expect(alertsSource).not.toMatch(/\bfetch\(/);
    expect(alertsSource).toMatch(/getMailer/);
  });
});
