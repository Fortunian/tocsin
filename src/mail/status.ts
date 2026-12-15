// The mail block of GET /v1/status (TCS-139 item 5): the warning of the
// sources row 'mail' (a failed alert row, a cap hit, unsigned mail, a knob out
// of range) and its time. The row is enabled = 0, so the sources list of
// /v1/status never shows it; this read is its own seam.

export interface MailStatus {
  last_warning: string | null;
  last_warning_at: string | null;
}

// PK seek on sources.
export const MAIL_STATUS_SQL = "SELECT last_warning, last_run_at FROM sources WHERE id = 'mail'";

export async function loadMailStatus(db: D1Database): Promise<MailStatus> {
  const row = await db.prepare(MAIL_STATUS_SQL).first<{ last_warning: string | null; last_run_at: string | null }>();
  return { last_warning: row?.last_warning ?? null, last_warning_at: row?.last_run_at ?? null };
}
