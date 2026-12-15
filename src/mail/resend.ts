import type { MailMessage, Mailer } from "./send";
import { MailSendError, timeoutSignal } from "./send";

// Resend Email API (TCS-97). A vendor protocol constant, not a knob.
const RESEND_SEND_URL = "https://api.resend.com/emails";

// Resend signs the mail with the DKIM key of the verified domain, so this
// adapter takes no DKIM config. Resend has no dry run: the PR suite uses the
// fake (src/mail/fake.ts). The key goes in the Authorization header only,
// never in a log line or an error message.
export class ResendMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly timeoutMs?: number,
  ) {}

  async send(msg: MailMessage): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` };
    if (msg.idempotencyKey) headers["Idempotency-Key"] = msg.idempotencyKey;
    const res = await fetch(RESEND_SEND_URL, {
      ...timeoutSignal(this.timeoutMs),
      method: "POST",
      headers,
      body: JSON.stringify({
        from: msg.from,
        to: [msg.to],
        subject: msg.subject,
        text: msg.text,
        ...(msg.headers ? { headers: msg.headers } : {}),
      }),
    });
    if (!res.ok) {
      const { message, code } = errorDetail(await res.text().catch(() => ""));
      throw new MailSendError(res.status, message.slice(0, 200), code);
    }
  }
}

// Resend answers an error as JSON with `message` and `name` fields; any other body is kept as text.
function errorDetail(body: string): { message: string; code?: string } {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") {
      const { message, name } = parsed as { message?: unknown; name?: unknown };
      const code = typeof name === "string" ? name.slice(0, 64) : undefined;
      if (typeof message === "string") return { message, code };
      return { message: body, code };
    }
  } catch {
    // not JSON
  }
  return { message: body };
}
