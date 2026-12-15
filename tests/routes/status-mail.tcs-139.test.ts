// TCS-139 T6 (item 5): GET /v1/status carries a `mail` object with the
// warning of the sources 'mail' row (written when alert rows end 'failed').
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { get } from "./seed.tcs-3";

describe("TCS-139 /v1/status mail", () => {
  it("shows the sources 'mail' last_warning and its time", async () => {
    const msg = "alert mail failed: 3 rows of list wl_status139: mail_send";
    const at = "2044-03-01T08:00:00.000Z";
    await env.DB.prepare("UPDATE sources SET last_warning = ?, last_run_at = ? WHERE id = 'mail'").bind(msg, at).run();

    const res = await get("/v1/status", "203.0.113.139");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mail?: { last_warning: string | null; last_warning_at: string | null } };
    expect(body.mail).toEqual({ last_warning: msg, last_warning_at: at });
  });

  it("answers null fields when the mail row has no warning", async () => {
    await env.DB.prepare("UPDATE sources SET last_warning = NULL, last_run_at = NULL WHERE id = 'mail'").run();

    const res = await get("/v1/status", "203.0.113.140");
    const body = (await res.json()) as { mail?: unknown };
    expect(body.mail).toEqual({ last_warning: null, last_warning_at: null });
  });
});
