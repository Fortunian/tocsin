import type { DkimConfig } from "./dkim";
import type { MailMessage, Mailer } from "./send";
import { MailSendError, dkimFields } from "./send";

// Test fake of the mail seam: 0 network calls. Each message is appended to a
// KV outbox per recipient, so a test reads it whatever isolate served the
// request. A message from FAKE_FAIL_FROM fails like a provider 500. With a
// DKIM config, the entry also carries the dkim_* fields the real body would.
export const FAKE_FAIL_FROM = "fail@fake.test";
const OUTBOX_TTL_SECONDS = 3600; // KV minimum is 60; a test outbox needs no more than an hour.

const outboxKey = (to: string) => `mail:fake:${to}`;
// TCS-139: keys the fake already accepted, so a repeat send dedups like the
// provider. The value is the accepted payload: a repeat with the same payload
// resolves with no new mail; a repeat with another payload answers like Resend,
// 409 invalid_idempotent_request.
const idemKey = (key: string) => `mail:fake:idem:${key}`;

export type FakeOutboxEntry = MailMessage & ReturnType<typeof dkimFields>;

export class FakeMailer implements Mailer {
  constructor(
    private readonly kv: KVNamespace,
    private readonly dkim: DkimConfig | null = null,
  ) {}

  async send(msg: MailMessage): Promise<void> {
    if (msg.from === FAKE_FAIL_FROM) throw new MailSendError(500, "fake failure");
    const payload = JSON.stringify([msg.to, msg.from, msg.subject, msg.text]);
    if (msg.idempotencyKey) {
      const seen = await this.kv.get(idemKey(msg.idempotencyKey));
      if (seen === payload) return;
      if (seen !== null) throw new MailSendError(409, "fake: same idempotency key, other payload", "invalid_idempotent_request");
    }
    const box = await readFakeOutbox(this.kv, msg.to);
    box.push({ ...msg, ...dkimFields(this.dkim) });
    await this.kv.put(outboxKey(msg.to), JSON.stringify(box), { expirationTtl: OUTBOX_TTL_SECONDS });
    if (msg.idempotencyKey) await this.kv.put(idemKey(msg.idempotencyKey), payload, { expirationTtl: OUTBOX_TTL_SECONDS });
  }
}

export async function readFakeOutbox(kv: KVNamespace, to: string): Promise<FakeOutboxEntry[]> {
  const raw = await kv.get(outboxKey(to));
  return raw === null ? [] : (JSON.parse(raw) as FakeOutboxEntry[]);
}
