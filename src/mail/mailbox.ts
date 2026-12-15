// TCS-139: the mailbox of an email address, for the per-email send caps.
// Plus-aliases (`local+tag@domain`) of one mailbox count as one mailbox.
// Only the plus rule: no provider-specific rules (no Gmail dot rule).
// An empty local part before the plus (`+tag@x`) is kept as is.
export function mailboxOf(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0) return e;
  const local = e.slice(0, at);
  const plus = local.indexOf("+");
  if (plus <= 0) return e;
  return local.slice(0, plus) + e.slice(at);
}
