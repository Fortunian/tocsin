# TCS-139 plan (rebuild r2): email alerts hotfix (unsubscribe Origin null, alert cap reserve, exactly-once send, email cursor, provider back-off, List-Unsubscribe)

Ticket: Fortunian/tocsin#139 (labels `hotfix`, `ai-build`). Part of #123. Follow-up of PR #134 (TCS-126).

## Why this is a rebuild, and what changes from build 202612151540
- Build `/root/harness/builds/tocsin-TCS-139-202612151540` built the whole ticket on branch `ticket/tcs-139` (head 4189309). The general review, the security lens and the refute lens all ended APPROVE on that head (`merged-review2.md`: VERDICT-REVIEW/SECURITY/REFUTE APPROVE; suite 222 files, 2096 tests, exit 0).
- It stopped at `bin/pr-self-check.sh`: `test-ownership: tests/routes/deliveries.tcs-11.test.ts is a test of TCS-11`. Migration 0047 adds `deliveries.send_key`, and that test pins the exact column list. The plan did not list it under "Tests that must change", so the PR body had no TEST-CHANGE line for it.
- `git merge-base origin/main origin/ticket/tcs-139` = 09ad823 = current origin/main. The branch is already on current main (it includes TCS-129 #141 and TCS-138 #142).
- This rebuild: (1) takes the approved code of `origin/ticket/tcs-139` as the start (same repo, no cross-repo read); (2) lists `tests/routes/deliveries.tcs-11.test.ts` under Tests that must change, so the PR body carries its TEST-CHANGE line; (3) fixes 2 NOTEs of the lenses that touch this ticket's own items (T10): the public `/v1/status` warning must not show another tenant's list id, and a re-keyed group after a rejected send must not reuse the old idempotency key; (4) lists every path bare under Files to touch (the scope gate marked the migration and the generated docs "foreign" last time).

Already on main? `git log origin/main --since=2026-12-15T15:33:18Z` shows only 8c5903f (TCS-129) and 09ad823 (TCS-138). Neither changes src/mail/*, src/routes/unsubscribe.ts, src/routes/watchlists.ts or src/routes/keys.ts. TCS-138 changed docs/API.md and site/docs.generated.ts (product coverage text) and TCS-129 changed src/routes/status.ts; the prior branch already sits on both. Nothing of this ticket is on main.
Migration number: main ends at 0046. Sibling TCS-140 claims 0048. This plan uses 0047.

## Spec changes from comments
none. The only comment (7742775699, board-harness-board, 2026-12-15T16:54:57Z) is the harness notice that the build stopped at the pr-self-check gate. It changes no scope; this rebuild answers it with the TEST-CHANGE line for tests/routes/deliveries.tcs-11.test.ts.

## Scope (from the ticket, 6 items)
1. Unsubscribe POST accepts `Origin: null`; the signed token is the authority. State changes only on POST.
2. Alert mail has its own global daily window and cap (settings rows), below the total, so key-confirmation mail keeps a reserve. Plus-aliases (`local+tag@domain`) count as one mailbox for the per-email caps.
3. Idempotency key to the provider (hash of list id + sorted advisory ids); fetch timeout shorter than the lease; lease time per list, not per pass; a row left `sending` after a provider success is resolved without a second send.
4. When `delivery` changes to `email` (create, PATCH, re-enable), move the list cursor to the feed head. State it in the API docs through the generator.
5. Provider 429/5xx does not use an attempt; back off; rows stay queued; pace the pass to the provider rate; a row that ends `failed` writes a source warning that `/v1/status` shows.
6. `MailMessage` gets optional headers; alert mail sends `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click) that reach the same signed POST.

## Design

### T0. Start from the approved branch
- `git checkout origin/ticket/tcs-139 -- <every path in Files to touch except the plan spec>`. Then run the full suite once before any new edit, to prove the base is green on this worktree.
- Do not copy `.harness/specs/TCS-139/plan.md` from the old branch; the harness writes its own.
VALIDATE: npm run typecheck && npx vitest run tests/mail tests/routes/unsubscribe.tcs-139.test.ts tests/watch/email-cursor.tcs-139.test.ts tests/routes/deliveries.tcs-11.test.ts
SATISFIES: all 6 Scope items (the approved implementation of items 1 to 6; T1 to T9 below describe what it holds)

### T1. Unsubscribe POST (item 1, item 6 receiver)
- `src/routes/unsubscribe.ts:34-37` `crossOrigin()`: `Origin: null` is treated like no Origin. A real foreign origin (`https://evil.example`) stays 403. `Referrer-Policy: no-referrer` stays (the token is in the URL).
- POST reads `list` and `token` from the form body; when the body has none, from the query string (RFC 8058 one-click posts `List-Unsubscribe=One-Click` to the header URL).
- GET stays write-free. The HMAC check runs on every path before the write.
VALIDATE: npx vitest run tests/routes/unsubscribe.tcs-139.test.ts
SATISFIES: "1: the unsubscribe POST accepts `Origin: null` (the signed token is the authority) ... Keep: state changes only on POST."

### T2. Mailbox normalization (item 2, plus-aliases)
- `src/mail/mailbox.ts`: `mailboxOf(email)` = trim, lowercase, drop `+tag` from the local part only. No Gmail dot rule.
- `src/routes/keys.ts`: the `em:` window hashes `mailboxOf(email)`. The stored `api_keys.email` does not change.
VALIDATE: npx vitest run tests/mail/alert-caps.tcs-139.test.ts -t "plus"
SATISFIES: "Count plus-aliases of one mailbox (`local+tag@domain`) as one mailbox for the per-email caps."

### T3. Alert caps: own global window + per-mailbox window (item 2)
- `src/mail/send-caps.ts` `reserveAlertSend` reserves 3 windows in one batch (all or none): `alertbox:<sha256(mailbox)>:<day>` (cap `mail.alerts_per_key_per_day`, 20), `alertday:<day>` (NEW row `mail.alerts_daily_cap`, 400), `day:<day>` (`mail.daily_send_cap`, 500). Alerts never take more than 400 of 500.
- Hold reasons `mail_cap_mailbox`, `mail_cap_alerts_day`, `mail_cap_day`.
- `readKnobs` (alerts.ts): if `mail.alerts_daily_cap` is not below `mail.daily_send_cap`, the pass logs `knob_out_of_range`, writes the mail warning and sends nothing (fail closed).
VALIDATE: npx vitest run tests/mail/alert-caps.tcs-139.test.ts
SATISFIES: "2: alert mail has its own global daily window and cap as `settings` rows, below the total, so that key-confirmation mail keeps a reserve that alerts cannot use."

### T4. Mail seam: headers, idempotency key, timeout, error class (items 3, 5, 6)
- `src/mail/send.ts`: `MailMessage.headers?`, `MailMessage.idempotencyKey?`; `MailSendError.code?`; `classifyMailError(err)` -> `transient` (429, >= 500, Resend 409 `concurrent_idempotent_requests`), `already_sent` (Resend 409 `invalid_idempotent_request`), `ambiguous` (AbortError, TimeoutError, TypeError), `rejected` (other 4xx). `getMailer(env, provider, dkim, opts?: { timeoutMs })`.
- `src/mail/resend.ts`: `Idempotency-Key` header, `headers` in the JSON body, `AbortSignal.timeout`. With none of them the request is the same as today.
- MailChannels (in send.ts): headers and timeout, no idempotency key (A4).
- `src/mail/fake.ts`: records headers and key. Same key + same payload: no new outbox entry. Same key + other payload: throws 409 `invalid_idempotent_request` (mirrors Resend; added by the refute fix round).
- keys.ts `getMailer` call: callers: left alone: key-confirm mail is out of scope.
VALIDATE: npx vitest run tests/mail/seam-headers.tcs-139.test.ts tests/mail/resend.tcs-97.test.ts
SATISFIES: "send an idempotency key to the provider ...; add a fetch timeout shorter than the lease" and "`MailMessage` gets optional headers"

### T5. Exactly-once alert send (items 3, 5)
- Migration 0047 adds `deliveries.send_key TEXT` (nullable).
- `src/mail/alerts.ts` `mailList`: per-list clock (`deps.clock` seam) for the lease end; group claim `ALERT_GROUP_CLAIM_SQL` picks one key with a due row and claims EVERY open row of that key, and claims nothing while a row of the key is `sending` under a live lease (the refute fix); else the fresh claim (`send_key IS NULL`); stamp `send_key` before the send under the lease guard; send with `idempotencyKey`.
- Result: success or `already_sent` -> delivered; `ambiguous` -> refund, attempt + 1, key kept; `transient` -> refund, `pending`, `next_at = now + mail.provider_retry_seconds`, attempt unchanged, key kept, the pass stops; `rejected` -> refund, attempt + 1, key cleared (`ALERT_UNKEY_SQL`), past the last step `failed`.
- Pacing: `mail.send_interval_ms` between sends (`deps.sleep` seam). `mail.send_timeout_ms` must be below `lease_seconds * 1000`, else the pass stops with a warning.
VALIDATE: npx vitest run tests/mail/alert-once.tcs-139.test.ts
SATISFIES: "3: send an idempotency key ...; take the lease time per list, not per pass; a row left in `sending` after a provider success is resolved without a second send." and "5: a provider 429 or 5xx does not use up a delivery attempt; back off and keep the rows queued; pace the pass to the provider's documented rate"

### T6. Failed rows write a warning that /v1/status shows (item 5)
- Every write that moves rows to `failed` (`no_recipient`, `advisory_missing`, `mail_send`) calls `warnFailed` -> `MAIL_WARNING_SQL` on the `sources` row `mail`.
- `src/mail/status.ts` `loadMailStatus(db)`: one primary-key read. `src/routes/status.ts` adds it as a 4th read in the existing `Promise.all` and answers `{ ...data, social, products, mail }`.
VALIDATE: npx vitest run tests/routes/status-mail.tcs-139.test.ts tests/routes/status-live.tcs-111.test.ts tests/routes/status-product-coverage.tcs-138.test.ts
SATISFIES: "a row that ends `failed` writes a source warning that `/v1/status` shows."

### T7. List-Unsubscribe headers (item 6)
- alerts.ts sends `List-Unsubscribe: <url>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. `unsubscribeUrl()` in `src/mail/alert-text.ts` builds the URL for both the header and the text body.
VALIDATE: npx vitest run tests/routes/unsubscribe.tcs-139.test.ts -t "one-click"
SATISFIES: "alert mail sends `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click) that reach the same signed POST."

### T8. Email cursor to feed head on a change to email (item 4)
- Create with email: `CREATE_WATCHLIST_SQL` already sets the cursor to the feed head; a test pins it.
- PATCH to email (`src/routes/watchlists.ts`): one batch, each statement guarded by `id AND key_id AND delivery <> 'email'`: skip the list's `pending` rows (`last_error = 'delivery_changed'`), move `cursor = MAX(cursor, feed head)`, then the existing UPDATE. Re-enable after unsubscribe is the same PATCH.
- docs/API.md "Email delivery" section states the cursor rule, plus-aliases, the alert cap, one-click unsubscribe and the `/v1/status` `mail` field. Regenerate `site/docs.generated.ts` with `npm run gen:docs`.
VALIDATE: npx vitest run tests/watch/email-cursor.tcs-139.test.ts && npm run gen:docs -- --check
SATISFIES: "4: when `delivery` changes to `email` (create with email, PATCH to email, re-enable), move the list cursor to the feed head ... State it in the API docs through the generator."

### T9. Migration 0047 (column + settings rows)
- `migrations/0047_mail_alert_hardening.sql`: `ALTER TABLE deliveries ADD COLUMN send_key TEXT;` and `INSERT OR IGNORE` rows `mail.alerts_daily_cap` 400, `mail.send_timeout_ms` 10000, `mail.send_interval_ms` 500, `mail.provider_retry_seconds` 300. Header carries the EXPLAIN QUERY PLAN of the group claim and the fresh claim (no new index: both stay on idx_deliveries_watchlist_status_next_at).
- `tests/worker/migrations.d/0047_mail_alert_hardening.txt`: the per-migration marker file.
- `tests/routes/deliveries.tcs-11.test.ts`: the exact column list gains `send_key` at the end. The assertion stays exact (TEST-CHANGE, see below).
VALIDATE: npm run migrate:local && npx vitest run tests/mail/alert-plan.tcs-139.test.ts tests/worker/migrations.tcs-1.test.ts tests/routes/deliveries.tcs-11.test.ts
SATISFIES: "alert mail has its own global daily window and cap as `settings` rows" (and the knobs of items 3 and 5)

### T10. Lens NOTEs on this ticket's own items (new in this rebuild)
- (a) Public warning: `warnFailed` (alerts.ts) writes `alert mail failed: <n> rows: <reason>` to the public `sources.mail.last_warning`. The list id goes only to the `console.error` line. `/v1/status` is unauthenticated, so another tenant's list id must not show there.
- (b) Re-key after a rejected send: `alertSendKey(watchlistId, advisoryIds, attempt)` hashes `list + "\n" + sorted ids`, and when the highest `attempt` of the claimed rows is above 0 it appends `"\n#" + attempt`. A first send (attempt 0) gives exactly the ticket's formula. A fresh claim after a `rejected` unkey (attempt now >= 1) gets a new key, so a provider that kept the old key cannot answer 409 `invalid_idempotent_request` for a mail it never accepted. The `ambiguous` path keeps the stamped key, so "a provider timeout followed by a retry carries the same idempotency key" still holds.
- New per-ticket test file `tests/mail/alert-notes.tcs-139.test.ts`: (a) a 422 past the last step -> `GET /v1/status` `mail.last_warning` contains the row count and reason and does NOT contain the list id; (b) 422 then a fresh claim of the same rows -> the second `idempotencyKey` differs from the first; a TypeError then retry -> same key; a first send key equals `sha256(list + "\n" + sorted ids)`.
- The existing tcs-139 tests that assert the list id in the warning (alert-once "failed row warning") are this ticket's own tests and change with it.
VALIDATE: npx vitest run tests/mail/alert-notes.tcs-139.test.ts tests/mail/alert-once.tcs-139.test.ts tests/routes/status-mail.tcs-139.test.ts
SATISFIES: "a row that ends `failed` writes a source warning that `/v1/status` shows" and "a row left in `sending` after a provider success is resolved without a second send" (iron rule 4: no lost or doubled alert)

## Files to touch
- src/routes/unsubscribe.ts
- src/mail/mailbox.ts
- src/routes/keys.ts
- src/mail/send-caps.ts
- src/mail/send.ts
- src/mail/resend.ts
- src/mail/fake.ts
- src/mail/alerts.ts
- src/mail/alert-text.ts
- src/mail/status.ts
- src/routes/status.ts
- src/routes/watchlists.ts
- migrations/0047_mail_alert_hardening.sql
- tests/worker/migrations.d/0047_mail_alert_hardening.txt
- docs/API.md
- site/docs.generated.ts
- tests/routes/unsubscribe.tcs-139.test.ts
- tests/mail/alert-caps.tcs-139.test.ts
- tests/mail/alert-once.tcs-139.test.ts
- tests/mail/seam-headers.tcs-139.test.ts
- tests/mail/alert-plan.tcs-139.test.ts
- tests/mail/alert-budget.tcs-139.test.ts
- tests/mail/alert-notes.tcs-139.test.ts
- tests/watch/email-cursor.tcs-139.test.ts
- tests/routes/status-mail.tcs-139.test.ts
- tests/mail/alert.tcs-126.test.ts
- tests/routes/deliveries.tcs-11.test.ts

## Tests that must change
- `tests/routes/deliveries.tcs-11.test.ts`: migration 0047 adds the nullable column `deliveries.send_key`, so the exact `PRAGMA table_info(deliveries)` column list gains `send_key` at its end; the assertion stays an exact list.
- `tests/mail/alert.tcs-126.test.ts`: the alert windows change from `alert:<key_id>:<day>` + `day:<day>` (2 windows) to `alertbox:<sha256 mailbox>:<day>` + `alertday:<day>` + `day:<day>` (3 windows), and the hold reason `mail_cap_key` becomes `mail_cap_mailbox`.
- `tests/mail/alert.tcs-126.test.ts`: a provider 5xx no longer uses an attempt (item 5), so the `retry:` cases that pin attempt + 1 use a 422 (a rejected send) in place of `MailSendError(500)`; the 5xx path is pinned by alert-once.tcs-139.

```pr-body-requires
TEST-CHANGE: tests/routes/deliveries.tcs-11.test.ts <- Tests that must change
TEST-CHANGE: tests/mail/alert.tcs-126.test.ts <- Tests that must change
## ASSUMPTIONS <- ambiguity rule
EXPLAIN <- T9 migration index proof
After deploy: unsubscribe Confirm in a real browser <- ticket Acceptance tests (after deploy)
```

## Verify (run, not edited)
- npm test
- npm run typecheck
- npm run migrate:local
- npm run gen:docs -- --check
- Regression suites: tests/mail/alert-plan.tcs-126.test.ts, tests/mail/alert-budget.tcs-126.test.ts, tests/mail/resend.tcs-97.test.ts, tests/routes/keys-caps.tcs-83.test.ts, tests/routes/keys-dkim.tcs-94.test.ts, tests/routes/keys-resend.tcs-97.test.ts, tests/routes/watchlists-email.tcs-126.test.ts, tests/routes/unsubscribe.tcs-126.test.ts, tests/worker/migrations.tcs-1.test.ts, tests/routes/status-live.tcs-111.test.ts, tests/routes/status-product-coverage.tcs-138.test.ts

## Shared files
- docs/API.md and site/docs.generated.ts: the ticket asks for the API docs "through the generator". scripts/gen-docs.mjs reads only docs/API.md; no folder seam exists. Edit only the "Email delivery" section; regenerate, never hand-edit the generated file. It is listed as a conflict hotspot (`src/site/data.ts` is not; this plan does not edit data.ts).
- tests/worker/migrations.d/: one new file (folder pattern).
- `tests/worker/migrations.tcs-1.test.ts`: this change does not edit the file. The plan only runs it (VALIDATE and the regression suites) to prove migration 0047 applies. The migration change goes in the new file `tests/worker/migrations.d/0047_mail_alert_hardening.txt`, which the suite reads from the folder.

## Sibling claims (not touched)
- TCS-140 claims migration 0048 and paths under src/check, src/watchlists, src/routes/products.ts, src/routes/watchlists-stack.ts, src/queue, src/ingest, packages/cli and their tests. This plan has no file in common with it: it uses migration 0047 and edits src/routes/watchlists.ts, which is a different file from the stack route.

## Changed symbols
- function `crossOrigin` (src/routes/unsubscribe.ts): `Origin: null` is not cross-origin.
- route `POST /v1/unsubscribe`: accepts Origin null; reads list/token from the query when the body has none (one-click).
- route `PATCH /v1/watchlists/:id`: a change to email moves the cursor to the feed head and skips pending rows.
- route `GET /v1/status`: adds a `mail` object.
- function `reserveAlertSend` / `refundAlertSend` / type `AlertWindows` / `AlertReserveResult` (src/mail/send-caps.ts): 3 windows, new result shape.
- function `alertWindows` / `reserveOrHold` (src/mail/alerts.ts): mailbox + alert-day windows.
- function `sendAlertEmails` / `mailList` / `retryStatements` / `warnFailed` (src/mail/alerts.ts): per-list lease, group claim, stamp, classification, pacing, warnings without list id. `AlertDeps` gains `clock`, `sleep`.
- function `alertSendKey` (src/mail/alerts.ts): optional attempt suffix (T10).
- format `ALERT_CLAIM_SQL`: inner read adds `send_key IS NULL`; new `ALERT_GROUP_CLAIM_SQL`, `ALERT_UNKEY_SQL`.
- format `MailMessage` (src/mail/send.ts): optional `headers`, `idempotencyKey`.
- function `getMailer`: optional `opts.timeoutMs`. callers: left alone: src/routes/keys.ts (key-confirm mail is out of scope).
- function `classifyMailError`, `mailboxOf`, `loadMailStatus`, `unsubscribeUrl` (new).
- class `MailSendError`: optional `code`. class `ResendMailer`, `FakeMailer`, MailChannels mailer: headers, key, timeout.
- format send_counters window keys: new `alertbox:`, `alertday:`; `em:` hashes the mailbox.
- format `sources.mail.last_warning` text: `alert mail failed: <n> rows: <reason>`.

## Design collisions
- `GET /v1/status`: combine — TCS-129 (8c5903f) and TCS-138 (09ad823) built the handler as `Promise.all([loadStatus, loadSocialStatus, loadProductCoverage])`. T6 adds `loadMailStatus` as a 4th parallel read and answers `{ ...data, social, products, mail }`; nothing else changes. The prior branch already does this on 09ad823.
- `POST /v1/unsubscribe`: combine — TCS-129 did not change src/routes/unsubscribe.ts; the text match was the regenerated docs line. T8 edits only "Email delivery" in docs/API.md and regenerates.

## Entry points
No UI app menu: tocsin is an API, an MCP server and a CLI.
- `PATCH /v1/watchlists/{id}` and `POST /v1/watchlists`: touched (T8).
- The unsubscribe link and the mail client's one-click unsubscribe: touched (T1, T7).
- `GET /v1/status`: touched (T6, T10).
- CLI `npx tocsin watch --email`: no change, because it calls the same create/PATCH routes.
- MCP server: no change, because it does not set delivery mode or send mail.
- /docs page: touched through the generator only (T8).

## Tables looked at
- none: this plan adds no table. It adds one nullable column `deliveries.send_key`. Looked at `send_counters` (window counts, not per-row state) and a once-ledger (none exists in tocsin; `deliveries` is already the exactly-once gate of iron rule 4, and the provider key dedups within its window).

## Performance
Reads per mailed list (sequential on purpose: claim, reserve, send are one ordered chain per list):
- group claim: 1 UPDATE..RETURNING on idx_deliveries_watchlist_status_next_at, bound to one list, LIMIT `mail.alerts_max_items`.
- fresh claim + load: 1 batch (2 statements). stamp: 1 UPDATE. reserve: 1 batch (3 statements, send_counters primary key). docs: 1 SELECT by primary key. result: 1 batch.
- Expected statements per mailed list: 9 (today 7). Lists per tick bounded by `mail.alerts_lists_per_tick` (200).
- PATCH to email: 3 statements in one batch (deliveries index prefix, watchlists primary key, `MAX(cursor)` on idx_advisories_cursor).
- `/v1/status` mail: 1 primary-key read, in parallel inside the existing `Promise.all`.
12-month rows: deliveries 1M+ (retention.deliveries_* rows exist), send_counters < 5k/day with 2-day retention, sources ~25. No list screen, no skeleton (API only). No new retention rule: no new table; send_counters retention deletes by `created_at`, so the new prefixes need no change.

## Failure modes
This plan changes no path under bin/ or worker/. For the record:
- Decision rule (`classifyMailError`): transient = 429, 500, 502, 503, 409 `concurrent_idempotent_requests`; already_sent = 409 `invalid_idempotent_request` only; ambiguous = AbortError, TimeoutError, TypeError; rejected = 400, 401, 403, 422, 409 with another name (source: Resend error docs, assumed). Test: seam-headers.tcs-139 decision table.
- Exit paths: transient stops the pass, rows pending, attempt unchanged, caps refunded. Test: alert-once "a 429 leaves the attempt count unchanged".
- Writer/reader round-trip: `send_key` (stamp -> group claim); `List-Unsubscribe` (alert pass -> POST /v1/unsubscribe); `sources.mail.last_warning` (warnFailed -> loadMailStatus). Tests: alert-once "D1 failure after a provider success"; unsubscribe.tcs-139 "one-click"; alert-notes.tcs-139 "warning shows count, not list id".
- Alert or freeze blast radius: the knob-out-of-range stop of the mail pass: worst case 1 error line and 1 warning per tick, alert mail only. Never fires with the seeded rows. Test: alert-once "timeout knob not below lease sends nothing".
- Defaults in prod: `mail.alerts_daily_cap` 400 (leaves 100 of 500 for key mail); `mail.send_timeout_ms` 10000 (below the 300 s lease); `mail.send_interval_ms` 500 (Resend 2 req/s, assumed); `mail.provider_retry_seconds` 300. Test: alert-plan.tcs-139 "seeds the 4 rows equal to their code fallbacks".
- Status evidence: `mail.last_warning` says "alert mail failed" only after a statement moved rows to `failed`. Test: alert-once "failed row warning" + status-mail.tcs-139.

## System invariants
(a) Cross-run state: `deliveries` (primary key watchlist_id, advisory_id) stays the exactly-once gate. `deliveries.send_key` binds a group of rows to one mail; a group is re-sent only whole and only with the same key. Rows never join a key after the stamp. `send_counters` (primary key window_key) holds the caps. No state in config JSON or KV (the fake's KV is test-only).
(b) Side effects (the provider send): order claim -> load -> reserve -> stamp -> send -> delivered. Delivered is written only after a provider accept or a 409 `invalid_idempotent_request` on a key that only this row set (or a subset of it) ever used. Success then D1 failure: rows stay `sending` with the key; the group re-send with the same key gets no second mail. Ambiguous: refund, attempt + 1, key kept. Transient: refund, attempt unchanged, key kept, pass stops. Rejected: refund, attempt + 1, key cleared; the next key differs (T10b). Not configured (no mailer, no unsubscribe key, knob out of range): nothing claimed, nothing sent.
(c) Adversarial negatives: unsubscribe with `Origin: https://evil.example` + valid token -> 403; `Origin: null` + bad token -> 400; GET with a valid token -> no change; `null` origin + token of another list -> 400. `mailboxOf`: `a@x.test` vs `b@x.test` differ; `a@x+1.test` (plus in the domain) is not stripped; `+tag@x.test` stays as is. PATCH: email -> email moves no cursor; another key's PATCH -> 404 and no row skipped; PATCH to poll or webhook moves no cursor. `already_sent`: a 409 with any other name is not already_sent. Public warning: never holds a list id or an email.
(d) Neighbors: the ingest cron (src/cron/run.ts) runs sendAlertEmails after the sweep; pacing adds at most 200 x 0.5 s = 100 s, and a transient error stops the pass early. The webhook sweep and consumer guard email rows with NOT_EMAIL_LIST_GUARD (unchanged). POST /v1/keys shares `day:` and the `em:` mailbox hash. The enqueue pass reads `watchlists.cursor`, which T8 moves only forward. TCS-140 (sibling) touches no mail or watchlists.ts path.

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "the unsubscribe POST accepts `Origin: null` (the signed token is the authority)" | T1 | src/routes/unsubscribe.ts | tests/routes/unsubscribe.tcs-139.test.ts "Origin null + valid token sets poll" |
| "Keep: state changes only on POST" / "a GET changes nothing" | T1 | src/routes/unsubscribe.ts | unsubscribe.tcs-139 "GET changes nothing" |
| "a POST with another site's Origin and no valid token changes nothing" | T1 | src/routes/unsubscribe.ts | unsubscribe.tcs-139 "foreign origin" |
| "alert mail has its own global daily window and cap as `settings` rows, below the total" | T3, T9 | src/mail/send-caps.ts, src/mail/alerts.ts, migrations/0047_mail_alert_hardening.sql | tests/mail/alert-caps.tcs-139.test.ts "alert window at cap, key-confirm mail still sends" + "seeded alerts cap below daily cap" |
| "Count plus-aliases of one mailbox (`local+tag@domain`) as one mailbox for the per-email caps" | T2, T3 | src/mail/mailbox.ts, src/routes/keys.ts, src/mail/send-caps.ts | alert-caps.tcs-139 "a+1 and a+2 share one per-email cap" |
| "send an idempotency key to the provider (hash of the list id plus the sorted advisory ids)" | T4, T5, T10 | src/mail/send.ts, src/mail/resend.ts, src/mail/alerts.ts | seam-headers.tcs-139 "Resend sends Idempotency-Key"; alert-notes.tcs-139 "first key = sha256(list + sorted ids)" |
| "add a fetch timeout shorter than the lease" | T4, T5 | src/mail/resend.ts, src/mail/send.ts, src/mail/alerts.ts | seam-headers.tcs-139 "fetch gets an AbortSignal"; alert-once "timeout knob not below lease sends nothing" |
| "take the lease time per list, not per pass" | T5 | src/mail/alerts.ts | alert-once "a pass that runs past the lease does not re-claim rows" |
| "a row left in `sending` after a provider success is resolved without a second send" | T5 | src/mail/alerts.ts, src/mail/fake.ts | alert-once "D1 failure after provider success -> exactly 1 message" |
| "a provider timeout followed by a retry carries the same idempotency key" | T5, T10 | src/mail/alerts.ts | alert-once "timeout then retry, same key"; alert-notes.tcs-139 "TypeError then retry -> same key" |
| Negative: no silent drop after a rejected send (lens NOTE) | T10 | src/mail/alerts.ts | alert-notes.tcs-139 "422 then fresh claim -> new key" |
| "move the list cursor to the feed head" (create, PATCH, re-enable) | T8 | src/routes/watchlists.ts | tests/watch/email-cursor.tcs-139.test.ts (create pin; PATCH 50 old -> 0; new -> 1; re-enable -> 0 old) |
| "State it in the API docs through the generator" | T8 | docs/API.md, site/docs.generated.ts | `npm run gen:docs -- --check` |
| "a provider 429 or 5xx does not use up a delivery attempt; back off and keep the rows queued" | T5 | src/mail/alerts.ts | alert-once "a 429 leaves the attempt count unchanged" + "a 503 ..." |
| "pace the pass to the provider's documented rate" | T5, T9 | src/mail/alerts.ts, migrations/0047_mail_alert_hardening.sql | alert-once "two lists: one sleep of mail.send_interval_ms" |
| "a row that ends `failed` writes a source warning that `/v1/status` shows" | T6, T10 | src/mail/alerts.ts, src/mail/status.ts, src/routes/status.ts | alert-once "failed row warning"; tests/routes/status-mail.tcs-139.test.ts; alert-notes.tcs-139 "no list id in public warning" |
| "`MailMessage` gets optional headers" | T4 | src/mail/send.ts | seam-headers.tcs-139 "headers reach the Resend body and the fake" |
| "alert mail sends `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click) that reach the same signed POST" | T7, T1 | src/mail/alerts.ts, src/mail/alert-text.ts, src/routes/unsubscribe.ts | unsubscribe.tcs-139 "one-click POST to the header URL sets poll" |
| "Budget test: 0 calls to the mail vendor in the suite" | all | - | tests/mail/alert-budget.tcs-139.test.ts (fetch spy: 0 calls) |
| Negative: "Duplicate mail" must stop (iron rule 4) | T5 | src/mail/alerts.ts | alert-once: 1 message across 3 passes; "mixed attempts + ambiguous send" |
| "After deploy: ... Confirm button in a real browser sets the list to `poll`" | T1 | - | not runnable here (no browser, no prod): `[NOTE] not verified here`; PR body carries the step |

## Acceptance tests
- `tests/routes/unsubscribe.tcs-139.test.ts`: POST `Origin: null` + valid token -> 200, `poll` (403 today); foreign Origin -> no change; `null` + token of another list -> 400; GET -> no change; one-click POST to the `List-Unsubscribe` URL from a real alert mail in the fake outbox -> `poll`.
- `tests/mail/alert-caps.tcs-139.test.ts`: alertday window at cap -> alert held `mail_cap_alerts_day`, `POST /v1/keys` still sends a confirm mail; seeded 400 < 500; `a+1@` and `a+2@` share the mailbox cap and the `em:` cap; `mailboxOf` negatives.
- `tests/mail/alert-once.tcs-139.test.ts`: D1 failure after success -> 1 message over 3 passes; TimeoutError then success -> same key; per-list lease; 429/503 -> attempt unchanged, pass stops, caps refunded; pacing; failed row warning; timeout knob >= lease -> 0 sends; mixed attempts + ambiguous send -> one whole-group mail; live-lease group -> no claim.
- `tests/mail/seam-headers.tcs-139.test.ts`: Resend key header, body headers, AbortSignal, body unchanged without them; `classifyMailError` table; fake 409 on same key + other payload.
- `tests/mail/alert-plan.tcs-139.test.ts`: EXPLAIN QUERY PLAN of both claims on 1,000 lists / 5,000 rows uses idx_deliveries_watchlist_status_next_at, no `SCAN deliveries`; 0047 seeds equal the fallbacks.
- `tests/mail/alert-budget.tcs-139.test.ts`: 0 fetch calls across a pass with key, headers, retry and defer.
- `tests/mail/alert-notes.tcs-139.test.ts` (new, T10): public warning holds count and reason, not the list id; 422 -> next key differs; TypeError -> same key; first key = ticket formula.
- `tests/watch/email-cursor.tcs-139.test.ts`: never-polled list, 50 old advisories, PATCH to email -> 0 email rows; 1 new advisory -> 1 row; create with email pin; unsubscribe then re-enable -> 0 old; another key -> 404; webhook pending row -> `skipped`.
- `tests/routes/status-mail.tcs-139.test.ts`: `GET /v1/status` returns `mail.last_warning`.
- `tests/routes/deliveries.tcs-11.test.ts`: column list includes `send_key` (TEST-CHANGE).
Regression risk: the suites under "Verify (run, not edited)".

## QA screens
- `GET https://tocsin.sh/v1/unsubscribe?list=<id>&token=<t>` (test list of an internal key): press Confirm in a real browser -> unsubscribed page; `GET /v1/watchlists/<id>` shows `delivery: poll`.
- `GET https://tocsin.sh/v1/status`: `mail` object present, no list id in its text.
- `https://tocsin.sh/docs#email-delivery`: the cursor and one-click text renders.

## Reproduction
REPRO: npx vitest run tests/routes/unsubscribe.tcs-139.test.ts -t "Origin null"
OBSERVED: POST /v1/unsubscribe with `Origin: null` and a valid token answers 403 `cross-origin unsubscribe is not allowed`; the list stays `email`.
EXPECTED: 200 unsubscribed page; the list is `poll`.
ROOT CAUSE: src/routes/unsubscribe.ts:36 (`crossOrigin` treats the string "null" as a foreign origin; `Referrer-Policy: no-referrer` at src/routes/unsubscribe.ts:16 makes browsers send it). Second defect: src/mail/alerts.ts alert windows put alerts in the shared `day:<day>` window with no alert-only cap. Third: src/mail/alerts.ts rows stay `sending` after a provider success with no send key.
BLAST RADIUS: (CodeGraph not available on this box; from grep) `crossOrigin` has 1 caller (the POST handler). `reserveAlertSend`/`alertWindows` are called only by `reserveOrHold` -> `mailList` -> `sendAlertEmails` <- src/cron/run.ts. `getMailer`/`MailMessage` are used by src/routes/keys.ts and src/mail/alerts.ts. The `day:` window is shared with POST /v1/keys and /v1/keys/rotate. The PATCH handler is the only writer of `delivery` besides create and unsubscribe. `deliveries` columns are pinned by tests/routes/deliveries.tcs-11.test.ts.

## ASSUMPTIONS
- A1. Item 1 gives two options. We accept `Origin: null` and keep `Referrer-Policy: no-referrer` (the token stays out of Referer). Other reading: switch to `same-origin`.
- A2. The row `mail.alerts_per_key_per_day` now caps one mailbox (all plus-aliases). A single-key user sees no change. Other reading: a new row `mail.alerts_per_mailbox_per_day`.
- A3. On a change to email, the list's `pending` rows become `skipped` (`delivery_changed`); `sending` rows are left alone. Other reading: move only the cursor.
- A4. MailChannels gets headers and the timeout but no idempotency key (prod uses Resend since migration 0031).
- A5. Pacing default 500 ms = Resend's documented 2 requests/s (source: assumed; a settings row).
- A6. A provider 429/5xx stops the rest of the pass; rows wait `mail.provider_retry_seconds`. Other reading: skip only that list.
- A7. A knob out of order stops the mail pass with an error line and a warning. Other reading: clamp and go on.
- A8. A Resend 409 `invalid_idempotent_request` means the first mail under that key was accepted; with whole-group claims and T10b, that key only ever carried this row set or a superset.
- A9. The `resume` route is not a "change to email" and does not move the cursor.
- A10. The idempotency key equals the ticket's formula for a first send. After a rejected send the attempt number is added (T10b), so the key cannot match a request the provider kept. Other reading: the bare formula always, and accept the silent-drop risk the lenses noted.
- A11. The public warning drops the list id (T10a); the list id stays in the log line. Other reading: keep the id (the lenses noted it as a disclosure).
- A12. The build starts from the approved code of `origin/ticket/tcs-139` (same repo) instead of re-deriving it. Board classifies KIND: bug (label hotfix); item 1 is a reproduced defect and items 2-6 harden the same area, so the class fits.

## Rules that bite (build-discipline.md)
D1 (mutation-check each behavior), D2 (unsubscribe and PATCH through the production routes; mail pass through sendAlertEmails), D9/D10 (classifyMailError is narrow), D11 (no `?? 0` on caps), D16 (key bound to the payload ids), D17 (mailboxOf the same at the key route and the alert reserve), D20 (additive migration), D25 (generated docs only via gen:docs), D42 (TEST-CHANGE line for EVERY edit of another ticket's test: deliveries.tcs-11 and alert.tcs-126; this was the cause of the last stop), D56 (assert owned fields only). Iron rules 4, 5, 7, 9.

## Design collision check (BH-5791)

Checked 14 listed and 0 derived symbols against main 09ad82397aa6..09ad82397aa6 and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 13
LINES: 620
DIFF_KB: 80

KIND: bug
SIZE: L
