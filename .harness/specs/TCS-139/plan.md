# TCS-139 plan: email alerts hotfix (unsubscribe Origin null, alert cap reserve, exactly-once send, email cursor, provider back-off, List-Unsubscribe)

Ticket: Fortunian/tocsin#139 (label `hotfix`, `ai-build`). Part of #123. Follow-up of PR #134 (TCS-126).
Already on main? `git log origin/main --since=2026-12-15T15:33:18Z` is empty. `git log origin/main -S crossOrigin -- src/routes/unsubscribe.ts` shows only TCS-126. Nothing of this ticket is on main.
Open PR #141 (TCS-129) adds migrations 0043-0045. Sibling TCS-138 claims 0046. This plan uses 0047.

## Spec changes from comments
none (the issue has 0 comments; the body is the spec).

## Scope (from the ticket, 6 items)
1. Unsubscribe POST accepts `Origin: null`; the signed token is the authority. State changes only on POST.
2. Alert mail has its own global daily window and cap (settings rows), below the total, so key-confirmation mail keeps a reserve. Plus-aliases (`local+tag@domain`) count as one mailbox for the per-email caps.
3. Idempotency key to the provider (hash of list id + sorted advisory ids); fetch timeout shorter than the lease; lease time per list, not per pass; a row left `sending` after a provider success is resolved without a second send.
4. When `delivery` changes to `email` (create, PATCH, re-enable), move the list cursor to the feed head. State it in the API docs through the generator.
5. Provider 429/5xx does not use an attempt; back off; rows stay queued; pace the pass to the provider rate; a row that ends `failed` writes a source warning that `/v1/status` shows.
6. `MailMessage` gets optional headers; alert mail sends `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click) that reach the same signed POST.

## Design

### T1. Unsubscribe POST (item 1, item 6 receiver)
- `src/routes/unsubscribe.ts:34-37` `crossOrigin()`: treat `Origin: null` like no Origin (not cross-origin). A real foreign origin (`https://evil.example`) stays 403. Keep `Referrer-Policy: no-referrer` (the token is in the URL; we do not leak it).
- POST reads `list` and `token` from the form body; when the body has none, it reads them from the query string. RFC 8058 one-click sends `POST <List-Unsubscribe URL>` with body `List-Unsubscribe=One-Click`, so list and token are in the URL.
- GET stays write-free.
VALIDATE: npx vitest run --project api tests/routes/unsubscribe.tcs-139.test.ts
SATISFIES: "1: the unsubscribe POST accepts `Origin: null` (the signed token is the authority) ... Keep: state changes only on POST."

### T2. Mailbox normalization (item 2, plus-aliases)
- New `src/mail/mailbox.ts`: `mailboxOf(email)` = trim, lowercase, drop `+tag` from the local part (`a+1@x.test` -> `a@x.test`). Nothing else (no Gmail dot rule; the ticket names only plus-aliases).
- `src/routes/keys.ts:99` the `em:` window hashes `mailboxOf(email)` in place of `email`. The stored `api_keys.email` does not change.
VALIDATE: npx vitest run --project api tests/mail/alert-caps.tcs-139.test.ts -t "plus-alias"
SATISFIES: "Count plus-aliases of one mailbox (`local+tag@domain`) as one mailbox for the per-email caps."

### T3. Alert caps: own global window + per-mailbox window (item 2)
- `src/mail/send-caps.ts`: `reserveAlertSend` reserves 3 windows in one D1 batch (all or none), reusing the existing 3-window SQL `RESERVE_INSERT_SQL`/`RESERVE_UPDATE_SQL`/`SNAPSHOT_SQL`/`REFUND_SQL` (same shape as POST /v1/keys):
  - `alertbox:<sha256(mailbox)>:<day>`, cap `mail.alerts_per_key_per_day` (20). One key has one email, so per mailbox is the stricter reading. No email in the window key, only its hash (as `em:`).
  - `alertday:<day>`, cap NEW row `mail.alerts_daily_cap` = 400.
  - `day:<day>`, cap `mail.daily_send_cap` = 500 (the total; the key-confirm mail also counts here).
  So alerts can never take more than 400 of 500. Key-confirm mail keeps at least 100.
- `AlertWindows` becomes `{ box, alertDay, day }`; result `{ reserved:false, cap: "mailbox" | "alerts_day" | "day" }`. `last_error` on hold: `mail_cap_mailbox`, `mail_cap_alerts_day`, `mail_cap_day`.
- `readKnobs` (alerts.ts) reads `mail.alerts_daily_cap`. If it is not below `mail.daily_send_cap`, the pass logs one `knob_out_of_range` error, writes the mail source warning, and sends nothing (rows stay pending). Fail closed: the seeded values are valid.
VALIDATE: npx vitest run --project api tests/mail/alert-caps.tcs-139.test.ts
SATISFIES: "2: alert mail has its own global daily window and cap as `settings` rows, below the total, so that key-confirmation mail keeps a reserve that alerts cannot use."

### T4. Mail seam: headers, idempotency key, timeout, error class (items 3, 5, 6)
- `src/mail/send.ts`: `MailMessage` gets `headers?: Record<string,string>` and `idempotencyKey?: string`. `MailSendError` gets an optional `code` (the vendor error name). New pure `classifyMailError(err)` -> `"transient"` (status 429 or >= 500, or Resend 409 `concurrent_idempotent_requests`), `"already_sent"` (Resend 409 `invalid_idempotent_request`: the key was used for an accepted mail), `"ambiguous"` (AbortError/TimeoutError/TypeError from fetch: the provider may have accepted it), `"rejected"` (other 4xx). `getMailer(env, provider, dkim, opts?: { timeoutMs?: number })`.
- MailChannels: sends `headers` in the body when present; `signal: AbortSignal.timeout(timeoutMs)` when set. No idempotency key (ASSUMPTION A4).
- `src/mail/resend.ts`: `Idempotency-Key` header when `idempotencyKey` is set; `headers` field in the JSON body when set; `signal: AbortSignal.timeout(timeoutMs)`; `errorDetail` also returns the JSON `name` as `code`. With no headers/key/timeout the request is byte-identical to today (tests/mail/resend.tcs-97.test.ts M1 stays green).
- `src/mail/fake.ts`: records `headers` and `idempotencyKey`; a second send with an idempotency key it already accepted appends nothing and resolves (mirrors the provider). Seen keys live in KV `mail:fake:idem:<key>` with the outbox TTL.
- keys.ts `getMailer` call: callers: left alone: the key-confirm mail is out of scope; it gets no timeout and no key.
VALIDATE: npx vitest run --project api tests/mail/seam-headers.tcs-139.test.ts
SATISFIES: "send an idempotency key to the provider ...; add a fetch timeout shorter than the lease" and "`MailMessage` gets optional headers"

### T5. Exactly-once alert send (item 3)
- Migration 0047 adds `deliveries.send_key TEXT` (nullable, additive).
- `src/mail/alerts.ts` `mailList`:
  1. Per-list time: `listNow = clock()` where production `clock = () => new Date(now + (Date.now() - wallStart))`; `deps.clock` is the test seam. Lease end = `listNow + lease_seconds` (fixes alerts.ts:214-215).
  2. Group claim first: new `ALERT_GROUP_CLAIM_SQL` claims the due rows (pending, or sending with an ended lease) of ONE stored `send_key` of the list. If it returns rows, the mail re-sends exactly that group with that key.
  3. Else the fresh claim (`ALERT_CLAIM_SQL` + `AND send_key IS NULL` in its inner read). After the docs load, `send_key = sha256hex(listId + "\n" + sorted sendIds joined "\n")` is stamped on the sendIds under the lease guard (`ALERT_STAMP_SQL`) BEFORE the send. A failed stamp throws: nothing was sent, the rows are re-claimed later.
  4. Send with `idempotencyKey = send_key`, `headers` from T7.
  5. Result by `classifyMailError`:
     - success or `already_sent`: delivered batch (as today). If that batch throws, rows stay `sending` with their `send_key`; the next tick's group claim re-sends with the same key; the provider (and the fake) answers without a second mail; then delivered.
     - `ambiguous`: refund caps, retry statements as today (attempt + 1, backoff), `send_key` kept, so the retry carries the same key.
     - `transient` (429/5xx): refund caps; `ALERT_DEFER_SQL`: status `pending`, `next_at = listNow + mail.provider_retry_seconds`, `last_error = 'mail_provider_<status>'`, attempt UNCHANGED, `send_key` kept; and the pass STOPS (no more lists this tick: back off).
     - `rejected` (other 4xx): as today (attempt + 1, backoff; past the last step `failed`).
  6. Pacing: before each send after the first in a pass, wait `mail.send_interval_ms` (500 ms = Resend's documented 2 requests/s; source: assumed, ASSUMPTION A5). `deps.sleep` is the test seam; production uses `scheduler.wait`.
  7. `mail.send_timeout_ms` (10000) must be below `lease_seconds * 1000`; else the pass logs `knob_out_of_range`, writes the mail warning and sends nothing.
VALIDATE: npx vitest run --project api tests/mail/alert-once.tcs-139.test.ts
SATISFIES: "3: send an idempotency key ...; take the lease time per list, not per pass; a row left in `sending` after a provider success is resolved without a second send." and "5: a provider 429 or 5xx does not use up a delivery attempt; back off and keep the rows queued; pace the pass"

### T6. Failed rows write a warning that /v1/status shows (item 5)
- alerts.ts: every write that moves rows to `failed` (`no_recipient`, `advisory_missing`, `mail_send` past the last step) also runs `MAIL_WARNING_SQL` with `alert mail failed: <n> rows of list <id>: <reason>` (ids and counts only, no email).
- New `src/mail/status.ts`: `loadMailStatus(db)` = `SELECT last_warning, last_run_at FROM sources WHERE id = 'mail'` (primary key). `src/routes/status.ts` adds it to its existing `Promise.all` and answers `mail: { last_warning, last_warning_at }`. The 'mail' row is `enabled = 0` (migration 0030), so `STATUS_SOURCES_SQL` in src/site/data.ts never shows it; this is the seam that does not touch data.ts.
VALIDATE: npx vitest run --project api tests/mail/alert-once.tcs-139.test.ts -t "failed row warning"
SATISFIES: "a row that ends `failed` writes a source warning that `/v1/status` shows."

### T7. List-Unsubscribe headers (item 6)
- alerts.ts passes `headers: { "List-Unsubscribe": "<" + unsubscribeUrl + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }`. The URL is the same `/v1/unsubscribe?list=..&token=..` the text body links (export a `unsubscribeUrl()` helper from `src/mail/alert-text.ts` so both use one builder).
VALIDATE: npx vitest run --project api tests/routes/unsubscribe.tcs-139.test.ts -t "one-click"
SATISFIES: "alert mail sends `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click) that reach the same signed POST."

### T8. Email cursor to feed head on a change to email (item 4)
- Create with email: `CREATE_WATCHLIST_SQL` already sets `cursor = MAX(advisories.cursor)` (src/routes/watchlists.ts:38-39). No code change; a test pins it.
- PATCH (`src/routes/watchlists.ts:171-175`): when the new delivery is `email`, one `DB.batch` runs, in order, each scoped by `id AND key_id AND delivery <> 'email'` (so email -> email is a no-op and another key's list is never touched):
  a. `UPDATE deliveries SET status = 'skipped', next_at = ?now, last_error = 'delivery_changed' WHERE watchlist_id = ?id AND status = 'pending' AND EXISTS (SELECT 1 FROM watchlists WHERE id = ?id AND key_id = ?key AND delivery <> 'email')` (index idx_deliveries_watchlist_status_next_at).
  b. `UPDATE watchlists SET cursor = MAX(cursor, (SELECT COALESCE(MAX(cursor), 0) FROM advisories)) WHERE id = ? AND key_id = ? AND delivery <> 'email'`.
  c. The existing UPDATE.
  Re-enable after unsubscribe is the same PATCH (the list is `poll` then), so it is covered.
- Docs: docs/API.md "Email delivery" section states the cursor rule, the plus-alias rule, the alert cap, one-click unsubscribe and the `/v1/status` `mail` field. Regenerate `site/docs.generated.ts` with `npm run gen:docs`.
VALIDATE: npx vitest run --project api tests/watch/email-cursor.tcs-139.test.ts && npm run gen:docs -- --check
SATISFIES: "4: when `delivery` changes to `email` (create with email, PATCH to email, re-enable), move the list cursor to the feed head ... State it in the API docs through the generator."

### T9. Migration 0047 (settings rows + column)
`migrations/0047_mail_alert_hardening.sql`, additive only, `INSERT OR IGNORE`:
- `ALTER TABLE deliveries ADD COLUMN send_key TEXT;` (no new index: every read of it is inside the existing `(watchlist_id, status, next_at)` index range of one list; EXPLAIN in the plan test).
- `mail.alerts_daily_cap` = 400; `mail.send_timeout_ms` = 10000; `mail.send_interval_ms` = 500; `mail.provider_retry_seconds` = 300.
- Header states the EXPLAIN QUERY PLAN of `ALERT_GROUP_CLAIM_SQL` and the changed `ALERT_CLAIM_SQL` on the 0037 seeded volume.
- `tests/worker/migrations.d/0047_mail_alert_hardening.txt` (empty marker file, the repo's per-migration list).
Code fallbacks in alerts.ts name each row (`FALLBACK_ALERTS_DAILY_CAP = 400 // mail.alerts_daily_cap`, etc.).
VALIDATE: npm run migrate:local && npx vitest run --project api tests/mail/alert-plan.tcs-139.test.ts tests/worker/migrations.tcs-1.test.ts
SATISFIES: "alert mail has its own global daily window and cap as `settings` rows" (and the knobs of items 3 and 5).

## Files to touch
- src/routes/unsubscribe.ts
- src/mail/mailbox.ts (new)
- src/routes/keys.ts
- src/mail/send-caps.ts
- src/mail/send.ts
- src/mail/resend.ts
- src/mail/fake.ts
- src/mail/alerts.ts
- src/mail/alert-text.ts
- src/mail/status.ts (new)
- src/routes/status.ts
- src/routes/watchlists.ts
- migrations/0047_mail_alert_hardening.sql (new)
- tests/worker/migrations.d/0047_mail_alert_hardening.txt (new)
- docs/API.md
- site/docs.generated.ts (generated by `npm run gen:docs`)
- tests/routes/unsubscribe.tcs-139.test.ts (new)
- tests/mail/alert-caps.tcs-139.test.ts (new)
- tests/mail/alert-once.tcs-139.test.ts (new)
- tests/mail/seam-headers.tcs-139.test.ts (new)
- tests/mail/alert-plan.tcs-139.test.ts (new)
- tests/mail/alert-budget.tcs-139.test.ts (new)
- tests/watch/email-cursor.tcs-139.test.ts (new)
- tests/routes/status-mail.tcs-139.test.ts (new)
- tests/mail/alert.tcs-126.test.ts (premise change, see below)

## Tests that must change
- `tests/mail/alert.tcs-126.test.ts`: the alert windows change from `alert:<key_id>:<day>` + `day:<day>` (2 windows) to `alertbox:<sha256 mailbox>:<day>` + `alertday:<day>` + `day:<day>` (3 windows), and the hold reason `mail_cap_key` becomes `mail_cap_mailbox`; the `cap:` cases and the counter reads in `retry:` move to the new window keys and `AlertWindows` shape.
- `tests/mail/alert.tcs-126.test.ts`: a provider 5xx no longer uses an attempt (item 5). `FailingMailer` throws `MailSendError(500)`; the two `retry:` cases pin attempt + 1 on a failed send. They change to a 422 (a rejected send, which still uses an attempt), so the cases keep pinning the backoff and `failed` path; the 5xx path is pinned by the new alert-once test.

Each of these goes in the PR body as a `TEST-CHANGE:` line.

```pr-body-requires
TEST-CHANGE: <- Tests that must change
## ASSUMPTIONS <- ambiguity rule
EXPLAIN <- T9 migration index proof
After deploy: unsubscribe Confirm in a real browser <- ticket Acceptance tests (after deploy)
```

## Verify (run, not edited)
- npm test
- npm run typecheck
- npm run migrate:local
- npm run gen:docs -- --check
- tests/mail/alert-plan.tcs-126.test.ts, tests/mail/alert-budget.tcs-126.test.ts, tests/mail/resend.tcs-97.test.ts, tests/routes/keys-caps.tcs-83.test.ts, tests/routes/keys-dkim.tcs-94.test.ts, tests/routes/keys-resend.tcs-97.test.ts, tests/routes/watchlists-email.tcs-126.test.ts, tests/routes/unsubscribe.tcs-126.test.ts, tests/worker/migrations.tcs-1.test.ts (regression risk; run, not edited)

## Shared files
- docs/API.md and site/docs.generated.ts: the ticket requires the API docs "through the generator", and docs/API.md is the only source of /docs (scripts/gen-docs.mjs reads only it). No folder seam exists. Edit only the "Email delivery" section and the `/v1/status` lines; regenerate, never hand-edit the generated file.
- tests/worker/migrations.d/: one new file (the folder pattern), not a shared list edit.
- `src/site/data.ts`: not edited. The plan names it only to say the change avoids it. The `/v1/status` mail field goes through the new file `src/mail/status.ts` (T6).
- `tests/worker/migrations.tcs-1.test.ts`: not edited, only run (VALIDATE and regression risk). It reads `tests/worker/migrations.d/*.txt` by glob, so the new migration adds the new file `tests/worker/migrations.d/0047_mail_alert_hardening.txt` instead.

## Sibling claims (not touched)
- TCS-138 holds docs/API.md and site/docs.generated.ts. Overlap is unavoidable (see Shared files). Every other TCS-138 path is avoided: the `/v1/status` mail field goes through a new `src/mail/status.ts` and `src/routes/status.ts`, not src/site/data.ts; the migration number is 0047, not 0046.

## Changed symbols
- function `crossOrigin` (src/routes/unsubscribe.ts): `Origin: null` is not cross-origin.
- route `POST /v1/unsubscribe`: accepts Origin null; reads list/token from the query when the body has none (one-click).
- route `PATCH /v1/watchlists/:id`: a change to email moves the cursor to the feed head and skips pending rows.
- route `GET /v1/status`: adds a `mail` object.
- function `reserveAlertSend` / `refundAlertSend` / type `AlertWindows` / `AlertReserveResult` (src/mail/send-caps.ts): 3 windows, new result shape.
- function `alertWindows` / `reserveOrHold` (src/mail/alerts.ts): mailbox + alert-day windows.
- function `sendAlertEmails` / `mailList` / `retryStatements` (src/mail/alerts.ts): per-list lease, group claim, stamp, classification, pacing, warnings. `AlertDeps` gains `clock`, `sleep`.
- format `ALERT_CLAIM_SQL`: inner read adds `send_key IS NULL`.
- format `MailMessage` (src/mail/send.ts): optional `headers`, `idempotencyKey`.
- function `getMailer`: optional `opts.timeoutMs`. callers: left alone: src/routes/keys.ts (key-confirm mail is out of scope).
- function `classifyMailError` (new), `mailboxOf` (new), `loadMailStatus` (new), `unsubscribeUrl` (new, alert-text.ts).
- class `MailSendError`: optional `code`.
- class `ResendMailer`, `MailChannelsMailer`, `FakeMailer`: headers, idempotency key, timeout.
- format send_counters window keys: new `alertbox:`, `alertday:`; `em:` hashes the mailbox.

## Entry points
No UI app menu: tocsin is an API, an MCP server and a CLI.
- `PATCH /v1/watchlists/{id}` and `POST /v1/watchlists`: touched (T8).
- The unsubscribe link and the mail client's one-click unsubscribe: touched (T1, T7).
- `GET /v1/status`: touched (T6).
- CLI `npx tocsin watch --email`: no change, because it calls the same create/PATCH routes.
- MCP server (workers/mcp): no change, because it does not set delivery mode or send mail.
- /docs site page: touched through the generator only (T8).

## Tables looked at
- none: this plan adds no table. It adds one nullable column `deliveries.send_key` (the per-row mail group id). Looked at `send_counters` (window counts, not per-row state) and a once-ledger (none exists in tocsin; the provider's idempotency key is the dedup within its 24 h window, and `deliveries` is already the exactly-once gate of iron rule 4).

## Performance
Reads per list in the mail pass (sequential on purpose, one list is one claim/reserve/send):
- group claim: 1 UPDATE..RETURNING via idx_deliveries_watchlist_status_next_at (watchlist_id, status, next_at); bound by one list's due rows, LIMIT mail.alerts_max_items.
- fresh claim + load: 1 batch (2 statements), as today.
- stamp: 1 UPDATE by primary key range of the claimed ids.
- reserve: 1 batch (3 statements) on send_counters primary key.
- docs: 1 SELECT by advisories primary key, as today.
- result: 1 batch. Expected statements per mailed list: 9 (today 7). Lists per tick bounded by mail.alerts_lists_per_tick (200).
- PATCH to email: 3 statements in one batch: deliveries by (watchlist_id, status) index prefix, watchlists by primary key, `MAX(cursor)` on advisories (cursor index, same as create).
- `/v1/status` mail: 1 primary-key read, in the existing Promise.all (parallel).
12-month rows: deliveries 1M+ (retention.deliveries_* rules exist), send_counters < 5k/day with 2-day retention, sources ~20.
No list screen, no loading skeleton (API only).

## Failure modes
This plan changes no path under bin/ or worker/. For the record:
- Decision rule (classifyMailError): transient = 429, 500, 502, 503, Resend 409 `concurrent_idempotent_requests`; not transient = 400, 401, 403, 422, 409 with another name. already_sent = 409 `invalid_idempotent_request` only. ambiguous = AbortError, TimeoutError, TypeError. Source: Resend error docs, assumed. Test: tests/mail/seam-headers.tcs-139.test.ts table test asserts every case.
- Exit paths: a transient error stops the pass; rows pending with attempt unchanged; caps refunded. Test: alert-once "a 429 leaves the attempt count unchanged and stops the pass".
- Writer/reader round-trip: `send_key` written by the stamp, read by the group claim. `List-Unsubscribe` written by the alert pass, read by POST /v1/unsubscribe. Test: alert-once "D1 failure after a provider success"; unsubscribe.tcs-139 "one-click".
- Alert or freeze blast radius: the new freeze is the knob-out-of-range stop of the mail pass. Worst case on the first tick: 1 error line and 1 warning on the sources 'mail' row per tick; scope is alert mail only (key-confirm mail and webhooks are not stopped). With the seeded rows it never fires. Test: alert-once "timeout knob not below lease sends nothing".
- Defaults in prod: `mail.alerts_daily_cap` 400 (below the 500 total, leaves 100 for key mail); `mail.send_timeout_ms` 10000 (well below the 300 s lease); `mail.send_interval_ms` 500 (Resend default 2/s, source: assumed); `mail.provider_retry_seconds` 300 (one lease). Test: alert-plan.tcs-139 "seeds the 4 rows equal to their code fallbacks".
- Status evidence: `/v1/status` `mail.last_warning` says "alert mail failed" only after a statement moved rows to `failed` in the same code path. Test: alert-once "failed row warning" + status-mail.tcs-139.

## System invariants
(a) Cross-run state: `deliveries` (primary key watchlist_id, advisory_id) stays the exactly-once gate. `deliveries.send_key` binds a group of rows to one mail; the group is re-sent only with the same key. `send_counters` (primary key window_key) holds the caps. No state in config JSON or KV (the fake's KV is test-only).
(b) Side effect semantics (the provider send):
   - Order: claim -> load -> reserve -> stamp send_key -> send -> mark delivered. Delivered is written only after the provider accepted (or answered already_sent). "Delivered without a send" is impossible: the only path to delivered is a resolved send or an `already_sent` answer.
   - Success then D1 failure: rows stay `sending` with the key; re-send with the same key; the provider dedups (Resend 24 h window; lease 300 s; backoff total about 14.6 h, inside 24 h).
   - Ambiguous (timeout/network): caps refunded, attempt + 1, key kept.
   - Transient (429/5xx): caps refunded, attempt unchanged, key kept, pass stops.
   - Rejected (4xx): caps refunded, attempt + 1, past the last backoff step `failed` + warning.
   - Not configured (no mailer, no unsubscribe key, knob out of range): nothing claimed, nothing sent, one error line (+ warning for knobs).
(c) Adversarial negatives:
   - unsubscribe: `Origin: https://evil.example` with a valid token -> 403, no change; `Origin: null` with a bad token -> 400, no change; GET with a valid token -> no change; POST with `null` origin and the token of ANOTHER list -> 400.
   - mailboxOf: `a+1@x.test` and `a+2@x.test` share; `a@x.test` and `b@x.test` do not; `a@x+1.test` (plus in the domain) is not stripped; `+tag@x.test` (empty local) stays as is.
   - PATCH: email -> email moves no cursor and skips no row; a PATCH by another key changes nothing (404) and skips no row of that list; PATCH to poll or webhook moves no cursor.
   - already_sent: a 409 with any other name is not already_sent.
(d) Neighbors: the ingest cron (src/cron/run.ts) runs sendAlertEmails after the sweep; pacing adds at most `interval * lists` (200 x 0.5 s = 100 s) to that cron; Workers cron wall time allows it, and a transient error stops the pass early. The webhook sweep and consumer guard email rows by NOT_EMAIL_LIST_GUARD (unchanged). The key-confirm route shares `day:<day>` and now `em:` mailbox hashes. The send_counters retention job deletes by created_at, so the new prefixes need no change. The enqueue pass reads `watchlists.cursor`, which T8 moves only forward (MAX).

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "the unsubscribe POST accepts `Origin: null` (the signed token is the authority)" | T1 | src/routes/unsubscribe.ts | tests/routes/unsubscribe.tcs-139.test.ts "Origin null + valid token sets poll" |
| "Keep: state changes only on POST" / "a GET changes nothing" | T1 | src/routes/unsubscribe.ts | unsubscribe.tcs-139 "GET changes nothing" |
| "a POST with another site's Origin and no valid token changes nothing" | T1 | src/routes/unsubscribe.ts | unsubscribe.tcs-139 "foreign origin" |
| "alert mail has its own global daily window and cap as `settings` rows, below the total" | T3, T9 | src/mail/send-caps.ts, src/mail/alerts.ts, migrations/0047 | tests/mail/alert-caps.tcs-139.test.ts "alert window at cap, key-confirm mail still sends" + "seeded alerts cap below daily cap" |
| "Count plus-aliases of one mailbox (`local+tag@domain`) as one mailbox for the per-email caps" | T2, T3 | src/mail/mailbox.ts, src/routes/keys.ts, src/mail/send-caps.ts | alert-caps.tcs-139 "a+1 and a+2 share one per-email cap" (alert box window and key `em:` window) |
| "send an idempotency key to the provider (hash of the list id plus the sorted advisory ids)" | T4, T5 | src/mail/send.ts, src/mail/resend.ts, src/mail/alerts.ts | seam-headers.tcs-139 "Resend sends Idempotency-Key"; alert-once "key = sha256(list + sorted ids)" |
| "add a fetch timeout shorter than the lease" | T4, T5 | src/mail/resend.ts, src/mail/send.ts, alerts.ts | seam-headers.tcs-139 "fetch gets an AbortSignal"; alert-once "timeout knob not below lease sends nothing" |
| "take the lease time per list, not per pass" | T5 | src/mail/alerts.ts | alert-once "a pass that runs past the lease does not re-claim rows" |
| "a row left in `sending` after a provider success is resolved without a second send" | T5 | src/mail/alerts.ts, src/mail/fake.ts | alert-once "D1 failure after provider success -> exactly 1 message" |
| "a provider timeout followed by a retry carries the same idempotency key" | T5 | src/mail/alerts.ts | alert-once "timeout then retry, same key" |
| "move the list cursor to the feed head" (create, PATCH, re-enable) | T8 | src/routes/watchlists.ts | tests/watch/email-cursor.tcs-139.test.ts (create pin, PATCH 50 old -> 0, new -> 1, re-enable after unsubscribe -> 0 old) |
| "State it in the API docs through the generator" | T8 | docs/API.md, site/docs.generated.ts | `npm run gen:docs -- --check` + tests/docs suite |
| "a provider 429 or 5xx does not use up a delivery attempt; back off and keep the rows queued" | T5 | src/mail/alerts.ts | alert-once "a 429 leaves the attempt count unchanged" + "a 503 ..." |
| "pace the pass to the provider's documented rate" | T5, T9 | src/mail/alerts.ts, migrations/0047 | alert-once "two lists: one sleep of mail.send_interval_ms between sends" |
| "a row that ends `failed` writes a source warning that `/v1/status` shows" | T6 | src/mail/alerts.ts, src/mail/status.ts, src/routes/status.ts | alert-once "failed row warning" + tests/routes/status-mail.tcs-139.test.ts |
| "`MailMessage` gets optional headers" | T4 | src/mail/send.ts | seam-headers.tcs-139 "headers reach the Resend body and the fake" |
| "alert mail sends `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click) that reach the same signed POST" | T7, T1 | src/mail/alerts.ts, src/mail/alert-text.ts, src/routes/unsubscribe.ts | unsubscribe.tcs-139 "one-click POST to the header URL sets poll" |
| "Budget test: 0 calls to the mail vendor in the suite" | all | - | tests/mail/alert-budget.tcs-139.test.ts (fetch spy: 0 calls across a pass with headers, key, retry and defer) |
| Negative: "Duplicate mail" must stop (iron rule 4) | T5 | src/mail/alerts.ts | alert-once: 1 message across 3 passes |
| "After deploy: ... Confirm button in a real browser sets the list to `poll`" | T1 | - | not runnable here (no browser, no prod): `[NOTE] not verified here`; PR body carries the step |

## Acceptance tests
- `tests/routes/unsubscribe.tcs-139.test.ts` (production route via `call`):
  - POST with `Origin: null` + valid token -> 200, delivery `poll`. (REPRO: 403 today.)
  - POST with `Origin: https://evil.example` + bad token -> 403/400, delivery stays `email`; with a valid token -> 403 still.
  - POST with `Origin: null` + token of another list -> 400, no change.
  - GET with a valid token -> delivery stays `email`.
  - One-click: render a real alert mail through `sendAlertEmails` to the fake, read `List-Unsubscribe` from the outbox entry, POST to that URL with body `List-Unsubscribe=One-Click` -> delivery `poll`. `List-Unsubscribe-Post` equals `List-Unsubscribe=One-Click`.
- `tests/mail/alert-caps.tcs-139.test.ts`:
  - alertday window at `mail.alerts_daily_cap`: alert send is held `mail_cap_alerts_day`, then `POST /v1/keys` for a new email answers 202 and the fake outbox has the confirm mail.
  - Seeded `mail.alerts_daily_cap` (400) < `mail.daily_send_cap` (500).
  - two keys `a+1@<tag>.test` and `a+2@<tag>.test`, per-mailbox cap 1: the first list mails, the second is held `mail_cap_mailbox`.
  - `POST /v1/keys` for `a+1@` then `a+2@` with `keys.email_sends_per_hour` reached -> 429 on the alias.
  - `mailboxOf` table incl. negatives from System invariants (c).
- `tests/mail/alert-once.tcs-139.test.ts`:
  - D1 batch with ALERT_DELIVERED_SQL throws once (DB proxy) -> fake outbox 1 message after the pass and after 2 later passes past the lease; rows end `delivered`.
  - a mailer that throws TimeoutError first, then succeeds: both calls carry the same `idempotencyKey` = sha256(list + sorted ids).
  - `deps.clock` advances past the lease between list 1 and list 2: list 2's rows have `next_at` = its own clock + lease; a parallel claim at that time claims 0 rows.
  - a mailer that throws `MailSendError(429)`: rows pending, attempt unchanged, `last_error = mail_provider_429`, second list not attempted, caps refunded; same for 503.
  - two lists in one pass: `deps.sleep` called once with `mail.send_interval_ms`.
  - a row past the last backoff step (422) ends `failed` and the sources 'mail' row has a `last_warning` naming the list id.
  - `mail.send_timeout_ms` >= lease: 0 sends, rows pending, warning written.
- `tests/mail/seam-headers.tcs-139.test.ts`: ResendMailer with a stubbed `fetch` (no network): `Idempotency-Key` header, `headers` in the body, an `AbortSignal` passed; without them the body equals today's. `classifyMailError` decision table (Failure modes). FakeMailer: same key twice -> 1 outbox entry; headers recorded.
- `tests/mail/alert-plan.tcs-139.test.ts`: EXPLAIN QUERY PLAN of `ALERT_GROUP_CLAIM_SQL` and the new `ALERT_CLAIM_SQL` on 1,000 lists / 5,000 rows uses idx_deliveries_watchlist_status_next_at, no `SCAN deliveries`; migration 0047 seeds the 4 rows equal to their code fallbacks.
- `tests/mail/alert-budget.tcs-139.test.ts`: fetch spy, a pass with headers + idempotency + a defer path -> 0 fetch calls.
- `tests/watch/email-cursor.tcs-139.test.ts`: never-polled list created as poll, 50 matching advisories seeded after it, PATCH to email, run enqueue + sendAlertEmails -> 0 email deliveries rows and 0 mails; one new advisory after the PATCH -> 1 pending row; create with email -> cursor = feed head; email -> poll (unsubscribe) -> 50 more -> PATCH email -> 0; PATCH by another key -> 404 and the list cursor unchanged; webhook list with a pending row -> PATCH email -> row `skipped`.
- `tests/routes/status-mail.tcs-139.test.ts`: write a warning on the 'mail' row, `GET /v1/status` -> `mail.last_warning` equals it.
Regression risk suites: tests/mail/alert.tcs-126 (changed, above), alert-plan.tcs-126, alert-budget.tcs-126, resend.tcs-97, keys-caps.tcs-83, keys-dkim.tcs-94, keys-resend.tcs-97, watchlists-email.tcs-126, unsubscribe.tcs-126, migrations.tcs-1, tests/routes/status-live.tcs-111 (reads /v1/status; additive field, must stay green).

## QA screens
- `GET https://tocsin.sh/v1/unsubscribe?list=<id>&token=<t>` (test list of an internal key): press Confirm in a real browser -> "unsubscribed" page; `GET /v1/watchlists/<id>` shows `delivery: poll`.
- `GET https://tocsin.sh/v1/status`: `mail` object present.
- `https://tocsin.sh/docs#email-delivery`: the new cursor and unsubscribe text renders.

## Reproduction
REPRO: npx vitest run --project api tests/routes/unsubscribe.tcs-139.test.ts -t "Origin null"
OBSERVED: POST /v1/unsubscribe with `Origin: null` and a valid token answers 403 `cross-origin unsubscribe is not allowed`; the list stays `email`.
EXPECTED: 200 unsubscribed page; the list is `poll`.
ROOT CAUSE: src/routes/unsubscribe.ts:36 (`crossOrigin` treats the string "null" as a foreign origin), triggered by src/routes/unsubscribe.ts:16 (`Referrer-Policy: no-referrer` makes the browser send `Origin: null`). Second defect: src/mail/alerts.ts:62-64 (`alertWindows` puts alerts in the shared `day:<day>` window with no alert-only cap). Third: src/mail/alerts.ts:275-281 (rows stay `sending` after a provider success with no send key).
BLAST RADIUS: (CodeGraph not available on this box; from grep) `crossOrigin` has 1 caller (the POST handler). `reserveAlertSend`/`alertWindows` are called only by `reserveOrHold` -> `mailList` -> `sendAlertEmails` <- src/cron/run.ts. `getMailer`/`MailMessage` are used by src/routes/keys.ts and src/mail/alerts.ts. The `day:` window is shared with POST /v1/keys and /v1/keys/rotate. The PATCH handler is the only writer of `delivery` besides create and unsubscribe.

## ASSUMPTIONS
- A1. Item 1 gives two options. We accept `Origin: null` and keep `Referrer-Policy: no-referrer` (the token stays out of Referer). Other reading: switch to `same-origin` and keep the null check.
- A2. The per-key alert cap row `mail.alerts_per_key_per_day` now caps one mailbox (all keys of `local+tag@domain` aliases). One key has one email, so a single-key user sees no change. Other reading: a new row `mail.alerts_per_mailbox_per_day` next to the per-key one.
- A3. On a change to email, pending deliveries rows of the list (left from webhook mode or from before an unsubscribe) become `skipped` with `last_error = delivery_changed`, because they are advisories from before the change. Only `pending` rows; `sending` rows of a live webhook claim are left alone. Other reading: move only the cursor.
- A4. MailChannels gets headers and the timeout but no idempotency key (its API documents none here; prod uses Resend since migration 0031). Other reading: also send a custom header there.
- A5. The pacing default 500 ms is Resend's documented default rate of 2 requests per second (source: assumed; it is a settings row, so ops can change it).
- A6. A provider 429/5xx stops the rest of the pass ("back off"); rows wait `mail.provider_retry_seconds` (300). Other reading: skip only the failing list and go on.
- A7. A misconfigured knob (`alerts_daily_cap` not below `daily_send_cap`, or `send_timeout_ms` not below the lease) stops the mail pass with an error line and a /v1/status warning. Other reading: clamp and go on.
- A8. A Resend 409 `invalid_idempotent_request` (same key, other payload) means the first mail was accepted, so the rows become delivered. The payload can differ when an advisory doc changed between tries.
- A9. The `resume` route (clears a pause) is not a "change to email" and does not move the cursor.
- A10. Board classifies this ticket KIND: bug (label hotfix). That fits: item 1 is a reproduced defect; items 2-6 are hardening in the same area.

## Rules that bite (build-discipline.md)
D1 (mutation-check each behavior), D2 (unsubscribe and PATCH through the production routes; mail pass through sendAlertEmails), D9/D10 (classifyMailError is narrow; never map a failure to delivered except the named 409), D11 (no `?? 0` on caps), D16 (idempotency key bound to the payload ids), D17 (mailboxOf applied the same at the key route and the alert reserve), D20 (migration additive), D25 (generated docs only via gen:docs), D42 (TEST-CHANGE lines for tcs-126 edits), D56 (assert owned fields only). Iron rules: 4 (exactly-once), 5 (knobs as rows), 7 (dedup before spend: reserve + send_key before the send), 9 (no secrets; fixture keys say fixture).

## Design collision check (BH-5791)

Checked 12 listed and 0 derived symbols against main 8a9cf81a0bac..8c5903fe3832 and 0 open PRs.
- `POST /v1/unsubscribe` (function, listed): main 8c5903fe3832, (text match). Resolution: combine.
- `GET /v1/status` (function, listed): main 8c5903fe3832, (text match). Resolution: combine.

## Size
FILES: 14
LINES: 380
DIFF_KB: 70

KIND: bug
SIZE: L

## Design collisions
- `POST /v1/unsubscribe`: combine — TCS-129 (8c5903f, #141) does not change src/routes/unsubscribe.ts; the text match is the regenerated `DOCS_HTML` line in site/docs.generated.ts (one line that holds the whole docs page) and one sentence in docs/API.md "Watch a server stack". T1 and T7 apply as planned; T8 edits only the "Email delivery" section of docs/API.md on top of the new main and regenerates site/docs.generated.ts with `npm run gen:docs`, so the TCS-129 infrastructure link stays.
- `GET /v1/status`: combine — TCS-129 made the handler `Promise.all([loadStatus, loadSocialStatus, loadProductCoverage])` and answers `{ ...data, social, products }`. T6 adds `loadMailStatus(c.env.DB)` as a fourth parallel read in that same `Promise.all` and answers `{ ...data, social, products, mail }`; the `products` block and `PRODUCT_COVERAGE_SQL` stay unchanged; no new sequential await.
