# TCS-126 plan (rebuild r2): email delivery mode for watch lists (rollout #123, wave 3 of 6)

## Ticket state

- Issue #126, open, labeled `ai-build`. The body is the spec. Two comments: liorwn #issuecomment-7721004575 (2026-12-15T02:21:06Z, the rollout rules, ADDS to the body) and the harness results-sweep comment #issuecomment-7722386388 (status only, no scope).
- Why a rebuild: PR #132 (branch `ticket/tcs-126`, head b98d88f) built this ticket. Review, security and refute lenses all ended APPROVE with NOTEs only. Main then moved to 95b9cb9 (TCS-130). The PR got a conflict the blocked-resolver could not fix, a fix round failed (typecheck rc 127, a box fault), and the resolver closed #132 unmerged at 05:50Z for a fresh build against current main. This plan is that fresh build.
- ALREADY ON MAIN? `git log origin/main --since=2026-12-15T02:20:36Z` shows e3b59e5 (TCS-111) and 95b9cb9 (TCS-130) only. Neither touches `src/queue`, `src/watchlists`, `src/mail`, `src/app.ts`, `packages/cli` or `docs/API.md`. `git log origin/main -S"delivery = 'email'"` finds nothing. Nothing of this ticket is on main.
- The only conflict of #132 with main: TCS-130 added `migrations/0038_osv_id_checks.sql` and edited the migration list test, and it wrote in that test: "0037 is held by TCS-126". So this build keeps the number 0037.
- Reference implementation: branch `origin/ticket/tcs-126` (commits 27576ac..b98d88f). Every product file there was reviewed APPROVE. The builder may take each file from that branch (`git checkout origin/ticket/tcs-126 -- <path>`) and then apply the changes this plan lists under "Changes against #132". It must NOT take `.harness/specs/TCS-126/plan.md` or the migration list test from that branch; the test is edited fresh against main.
- No sibling claims: `/root/harness/state/claims/tocsin/` is empty.

## Spec changes from comments

- 7721004575 — liorwn — adds the rollout rules to this wave: email alerts are free and capped at 20 alert emails per key per day (in the body too; T1, T5); "No test and no production proof writes to a client-visible surface. Email proofs use an internal inbox" (T10 tests on the fake transport; post-deploy proof to an internal inbox, QA screens); "Each wave updates its own user-facing surfaces through the generators and never edits a generated file by hand" (T9); repo iron rules: additive schema, indexes plus EXPLAIN proof, knobs as DB rows, dedup before a metered call, no LLM (T1, T5, T6, T10). The rule "Each wave starts by fetching its live upstream feed once" does not apply: this wave reads no upstream feed. No scope removed.
- 7722386388 — board-harness-board — status comment (PR #132 built, not merged). It changes no scope.

## Scope

1. `delivery: "email"` is a third delivery mode on every watch list (filter lists and lockfile lists; stack lists arrive with #125 and use the same column). The recipient is always `api_keys.email` of the key that owns the list. No other address is accepted.
2. All due matches of one list in one cron tick go into ONE plain-text email. Subject: count plus worst severity. One block per advisory: product or package, user's version, fixed version, severity, exploited, source link. Deterministic text, no LLM.
3. `deliveries` stays the exactly-once gate. A failed send goes back to `pending` on `webhooks.backoff_seconds` and is never sent twice.
4. Caps as settings rows, counted in `send_counters`: `mail.alerts_per_key_per_day` (20) and the existing `mail.daily_send_cap`. A capped send writes a warning and the rows wait for the next UTC day.
5. Every alert email has an unsubscribe link: signed token, GET confirm page that writes nothing, POST that sets the list to `poll`.
6. Mail goes only through `getMailer()` (`src/mail/send.ts`). Tests use `MAIL_TRANSPORT=fake`, 0 network calls.
7. CLI `tocsin watch --email`. Docs through `npm run gen:docs`.

Out of scope (ticket): other recipient addresses, digests longer than one tick, HTML templates. Also out: `tocsin stack watch --email` (#125 not merged, see ASSUMPTIONS).

## Design (same as #132; see that branch for the code)

- Enqueue (`src/queue/enqueue.ts`): `WEBHOOK_LISTS_SQL` keeps its text. New `EMAIL_LISTS_SQL` (`delivery = 'email'`, index `idx_watchlists_delivery`) with KV rotation key `email:enqueue:after`. One per-list loop for both modes; the cursor guard binds the mode. Email lists get `pending` rows and NO queue message.
- Dependency match (`src/watchlists/dependencies.ts`, `src/queue/dependency-match.ts`): `w.delivery IN ('webhook','email')`, selects `w.delivery`; queue messages only for webhook rows. The `(ecosystem, name)` keying does not change.
- Webhook lane guard: `SWEEP_SQL` (enqueue.ts) and `CLAIM_SQL` (`src/queue/run.ts`) add `NOT EXISTS (SELECT 1 FROM watchlists w WHERE w.id = deliveries.watchlist_id AND w.delivery = 'email')`.
- Mail pass `sendAlertEmails(env, now, deps?)` (`src/mail/alerts.ts`), called in `src/cron/run.ts` after `sweepDeliveries`, own try/catch:
  1. Knobs in one `Promise.all`. No mailer or no `WEBHOOK_KEK`: one alert line `mail_alerts_not_configured`, no claim, no send.
  2. `ALERT_LISTS_SQL`: unpaused email lists with due rows, `LIMIT mail.alerts_lists_per_tick`.
  3. Per list (sequential, one transaction each): claim at most `mail.alerts_max_items` due rows to `sending` with a lease, and load list + `api_keys.email`; reserve both `send_counters` windows (`alert:<key>:<day>` and `day:<day>`) atomically BEFORE the send; refused → rows `pending` at next UTC midnight, `last_error` `mail_cap_key` / `mail_cap_day`, warn line, and for the day cap the `sources.mail.last_warning`; send via the mailer; success → rows `delivered` under the lease guard; throw → refund both windows, rows `pending` at `now + backoff[attempt]`, `last_error = 'mail_send'`, past the last step `failed`. No recipient → rows `failed`, `no_recipient`, no send.
  4. One summary line `{lane:"mail-alerts", lists, emails, rows, capped, send_errors}`.
- Text: `src/mail/alert-text.ts` `renderAlertEmail()`, pure. Every value from the stored record (CLAUDE.md rule 10).
- Unsubscribe: `src/mail/unsubscribe-token.ts` (`v1.` + HMAC-SHA256 over `unsubscribe:v1:<id>`, key by HKDF from `WEBHOOK_KEK`, constant-time verify), `src/routes/unsubscribe.ts` (GET page writes nothing; POST, cross-origin refused, `UPDATE ... SET delivery='poll' ... WHERE id=? AND delivery='email'`), `site/unsubscribe.ts` (pages), mounted in `src/app.ts` with `authIpRateLimit`.
- `parseDelivery` (`src/watchlists/filter.ts`): accepts `email`; `webhook_url` with email → 400; body fields `email`, `email_to`, `to`, `address` → 400; unknown mode error `delivery must be poll, webhook or email`.
- Migration `migrations/0037_email_delivery.sql`: `CREATE INDEX IF NOT EXISTS idx_deliveries_watchlist_status_next_at ON deliveries (watchlist_id, status, next_at)` plus 5 `INSERT OR IGNORE` settings rows: `mail.alerts_per_key_per_day`=20, `mail.alerts_lists_per_tick`=200, `mail.alerts_max_items`=100, `mail.alerts_lease_seconds`=300, `mail.unsubscribe_base_url`=`https://tocsin.sh`. Each has a `FALLBACK_*` constant whose comment names the row. Header carries the EXPLAIN at seeded volume.

## Changes against #132 (from its review NOTEs)

- C1 (refute NOTE 1): `ALERT_CLAIM_SQL` adds `AND EXISTS (SELECT 1 FROM watchlists w WHERE w.id = ?1 AND w.delivery = 'email' AND w.paused_at IS NULL)`. A list that left email between the list read and the claim claims nothing, so its rows are not marked `failed` by `no_recipient`. New test case in `tests/mail/alert.tcs-126.test.ts`.
- C2 (review NOTE 1, refute NOTE 4): the comment above `ALERT_LISTS_SQL` names the index the measured EXPLAIN uses (`idx_watchlists_delivery` driving, `idx_deliveries_watchlist_status_next_at` probe). Plan and test agree with the measured plan: the plan test accepts those two and refuses a bare SCAN of `deliveries`.
- C3 (refute NOTE 3): docs/API.md and docs/OPERATING.md say that `webhooks.enqueue_max_lists` applies per mode (webhook pass, then email pass).
- C4 (review NOTE 3): the TEST-CHANGE lines below go in the commit and the PR body.
- C5: the migration list test is edited against main's current text (0037 between 0036 and 0038).

## Files to touch

- `migrations/0037_email_delivery.sql` (new)
- `src/watchlists/filter.ts`
- `src/watchlists/dependencies.ts`
- `src/queue/enqueue.ts`
- `src/queue/dependency-match.ts`
- `src/queue/run.ts`
- `src/mail/alerts.ts` (new)
- `src/mail/alert-text.ts` (new)
- `src/mail/alert-caps.ts` (new)
- `src/mail/unsubscribe-token.ts` (new)
- `src/routes/unsubscribe.ts` (new)
- `site/unsubscribe.ts` (new)
- `src/app.ts`
- `src/cron/run.ts`
- `packages/cli/src/cli.ts`
- `packages/cli/src/feed.ts`
- `packages/cli/src/watch-list.ts`
- `packages/cli/src/api.ts`
- `packages/cli/README.md`
- `docs/API.md`
- `site/docs.generated.ts` (only through `npm run gen:docs`)
- `docs/RETENTION.md`
- `docs/OPERATING.md`
- `tests/mail/alert.tcs-126.test.ts` (new)
- `tests/mail/alert-plan.tcs-126.test.ts` (new)
- `tests/mail/alert-text.tcs-126.test.ts` (new)
- `tests/mail/alert-budget.tcs-126.test.ts` (new)
- `tests/routes/unsubscribe.tcs-126.test.ts` (new)
- `tests/routes/watchlists-email.tcs-126.test.ts` (new)
- `tests/cli/watch-email.tcs-126.test.ts` (new)
- `tests/routes/webhooks-plan.tcs-11.test.ts`
- `tests/worker/migrations.tcs-1.test.ts`

## Verify (run, not edited)

- `npm test`, `npm run typecheck`, `npm run migrate:local`, `npm run gen:docs -- --check`, `npm run gen:skills -- --check`.
- Regression risk (not edited): `tests/routes/deliveries.tcs-11.test.ts` (plans on `SWEEP_SQL`, `CLAIM_SQL`, `WEBHOOK_LISTS_SQL`, `buildEnqueueStatements`), `tests/queue/*.tcs-11.test.ts`, `tests/queue/*.tcs-82.test.ts`, `tests/watch/dependency-match.tcs-37.test.ts`, `tests/watch/lockfile-plan.tcs-37.test.ts`, `tests/routes/watchlists*.tcs-8.test.ts`, `tests/routes/keys-budget.tcs-64.test.ts`, `tests/cli/watch-upload.tcs-37.test.ts`, `tests/contract/mail-resend.contract.tcs-97.test.ts` (not run on PR; adapter unchanged). Callers found by grep (CodeGraph not available): `parseDelivery` ← `src/routes/watchlists.ts`; `sweepDeliveries`/`enqueueDeliveries` ← `src/cron/run.ts`; `CLAIM_SQL` ← `runQueue` in `src/queue/run.ts`; `DEPENDENCY_MATCH_SQL` ← `enqueueDependencyMatches`.

## Tests that must change

- `tests/routes/webhooks-plan.tcs-11.test.ts`: the premise "`email` is an invalid delivery mode" changes; the 2 invalid-mode probes (lines 94 and 107) use `"sms"`. The asserts (400, row unchanged) stay.
- `tests/worker/migrations.tcs-1.test.ts`: the premise "0037 is held, the list is 0001..0036 and 0038" changes; the test name and the list add `0037_email_delivery.sql` between 0036 and 0038, and the "held by TCS-126" comment line is updated.

## Changed symbols

- format `migrations/0037_email_delivery.sql`: new index and 5 settings rows.
- function `parseDelivery`: accepts `email`; refuses address fields.
- function `enqueueDeliveries`: also runs email lists; no queue message for them.
- function `buildEnqueueStatements`: cursor guard binds the delivery mode, appended last in the params. callers: left alone: the TCS-11 plan test passes the same leading params.
- function `enqueueDependencyMatches`: email rows get no queue message.
- format `DEPENDENCY_MATCH_SQL`: `delivery IN ('webhook','email')`, selects `w.delivery`.
- format `SWEEP_SQL`: excludes email lists.
- format `CLAIM_SQL`: excludes email lists.
- function `sendAlertEmails`, `renderAlertEmail`, `reserveAlertSend`, `refundAlertSend`, `unsubscribeToken`, `verifyUnsubscribeToken`: new.
- route `GET /v1/unsubscribe`, route `POST /v1/unsubscribe`: new.
- function `runCron`: calls `sendAlertEmails` after the sweep.
- verb `tocsin watch --email`: new flag.

## Tasks

T1. Migration 0037: index plus 5 settings rows; migration list test updated (C5).
VALIDATE: `npm run migrate:local` exits 0; `npx vitest run tests/worker/migrations.tcs-1.test.ts tests/mail/alert-plan.tcs-126.test.ts` passes.
SATISFIES: "Caps as `settings` rows" and comment 7721004575 "indexes plus a retention rule plus an `EXPLAIN QUERY PLAN` proof".

T2. `parseDelivery` and `DeliverySetting` learn `email`; address fields refused; webhooks-plan.tcs-11 probes move to `"sms"`.
VALIDATE: `npx vitest run tests/routes/watchlists-email.tcs-126.test.ts tests/routes/webhooks-plan.tcs-11.test.ts`.
SATISFIES: "`delivery: \"email\"` on any watch list … The address is the confirmed email of the API key owner; no other address is accepted."

T3. Enqueue and dependency match write email rows with no queue message; sweep and claim skip email lists.
VALIDATE: `npx vitest run tests/mail/alert.tcs-126.test.ts -t "enqueue"` and `npx vitest run tests/routes/deliveries.tcs-11.test.ts tests/watch tests/queue` pass.
SATISFIES: "the dependency-match read (`src/watchlists/dependencies.ts`, today `delivery='webhook'`) and the enqueue pass learn the new mode."

T4. `renderAlertEmail`: subject, per-advisory block, unsubscribe footer.
VALIDATE: `npx vitest run tests/mail/alert-text.tcs-126.test.ts`.
SATISFIES: "subject with the count and the worst severity; one line per advisory: product or package, the user's version, fixed version, severity, exploited, source link. Deterministic text, no LLM."

T5. `reserveAlertSend` / `refundAlertSend` on two `send_counters` windows, atomic.
VALIDATE: `npx vitest run tests/mail/alert.tcs-126.test.ts -t "cap"`.
SATISFIES: "Caps as `settings` rows, counted in `send_counters`: 20 alert emails per key per day, and the existing `mail.daily_send_cap`. A capped send records a warning and stays queued for the next day."

T6. `sendAlertEmails` (with C1 claim guard and C2 comment) and cron wiring.
VALIDATE: `npx vitest run tests/mail/alert.tcs-126.test.ts -t "one email|retry|webhook|switched"`.
SATISFIES: "All matches of one list in one tick go into one email", "`deliveries` stays the exactly-once gate … A failed send retries with the existing backoff and never sends 2 times", "Mail goes through the existing seam".

T7. Unsubscribe token, routes, pages, mount.
VALIDATE: `npx vitest run tests/routes/unsubscribe.tcs-126.test.ts`.
SATISFIES: "Every alert email has an unsubscribe link (signed token, confirm page plus POST, never a state change on GET) that sets the list to `poll`."

T8. CLI `tocsin watch --email` (exit 0 ok, 2 no key, 3 API failure; `--upload --email`; USAGE lists it).
VALIDATE: `npx vitest run tests/cli/watch-email.tcs-126.test.ts`.
SATISFIES: "CLI: `tocsin watch --email`".

T9. Docs: docs/API.md "Email delivery" section and route rows (with C3), packages/cli/README.md, docs/RETENTION.md and docs/OPERATING.md lines in sorted place; then `npm run gen:docs`.
VALIDATE: `npm run gen:docs -- --check && npm run gen:skills -- --check` exit 0; `grep -n "Email delivery" docs/API.md site/docs.generated.ts` shows both.
SATISFIES: "Docs through the generators." and comment 7721004575 "never edits a generated file by hand".

T10. Budget and plan tests.
VALIDATE: `npx vitest run tests/mail/alert-budget.tcs-126.test.ts tests/mail/alert-plan.tcs-126.test.ts`.
SATISFIES: "Budget test: the suite makes 0 calls to the mail vendor." and iron rule 2.

## Edge cases

- E1. Webhook→email switch with pending rows: CLAIM guard keeps the webhook consumer off; the mail pass sends them next tick.
- E2. Email→poll switch (PATCH or unsubscribe) with pending rows: not mailed; they end `failed` through the existing webhook consumer path, same as a webhook→poll switch today.
- E3. Email→webhook switch during a mail pass: the C1 guard claims nothing; the sweep sends the rows to the new webhook.
- E4. Key deleted: load finds no recipient → rows `failed`, `no_recipient`, no send.
- E5. More than `mail.alerts_max_items` due rows: the rest go in the next tick's mail.
- E6. Overlapping ticks: the lease gives each row to one tick.
- E7. No mailer or no KEK: nothing claimed, one alert line per tick.
- E8. Day cap shared with `POST /v1/keys` (ticket: "the existing `mail.daily_send_cap`"): documented in docs/OPERATING.md.
- E9. Crash between send and the delivered write: one duplicate mail after the lease, inside the caps; documented (same window as the webhook lane).

## Iron laws that bite

- UI: only two static pages (confirm, done), no table; mobile-safe markup like `site/keys.ts`. Sortable headers, list-over-cards, drill-down: n/a.
- DB-driven config: 5 new `mail.*` rows; every constant is a commented fallback. No hardcoded knob.
- Indexes and EXPLAIN: one new index; every new statement has an EXPLAIN assertion at seeded volume, with and without ANALYZE (T10).
- No per-row correlated subquery over a large table: the email guards are primary-key probes of `watchlists` per row already read, same shape as the `paused_at` guard.
- Retention: no new table; existing `deliveries` and `send_counters` retention covers the rows (T9 documents it).
- RLS: D1, not Supabase. n/a.
- De-AI: fixed template, no model output. Model id: none.
- Dedup before spend: claim + reserve before the Resend call; refused reserve sends nothing; failed send refunds.
- Scalable tests: seam `src/mail/send.ts`; fake `src/mail/fake.ts`; contract test `tests/contract/mail-resend.contract.tcs-97.test.ts` (adapter unchanged). Unique ids per test; the failing mailer is injected through `deps`, never a shared settings row.

## build-discipline rules that bite

- Per-ticket test files (`*.tcs-126.*`); the two other-ticket test edits are listed under "Tests that must change" with TEST-CHANGE lines.
- Generated files only through `gen:docs`.
- One heavy check at a time; nothing in the background.
- Hotspot `docs/RETENTION.md`: lines in their sorted place.

## Performance

- Per tick: knobs in one parallel `Promise.all`; 1 list read; per list about 7 statements (claim+load batch 2, reserve batch 3, docs read 1, result batch 2), sequential on purpose (one transaction per list; D1 runs one statement at a time). At most 1 + 7 × 200.
- Unsubscribe: GET 0 reads; POST 1 UPDATE by primary key.
- 12-month rows: `deliveries` past 100k; `watchlists` under 100k; `send_counters` bounded by 2-day retention; `api_keys` under 100k. Every `deliveries` read is an index range or primary-key probe, bounded by a LIMIT knob. No list screen, no payload budget. No loading skeleton (API and cron only).

## Entry points

- API `POST /v1/watchlists`, `PATCH /v1/watchlists/:id`: touched (T2).
- CLI `tocsin watch`: touched (T8).
- Docs page `/docs`: touched (T9).
- MCP server: no change, because it has no watch list or delivery tool.
- Skill text: no change, because it does not describe delivery modes.
- Site landing and status pages: no change, because they show no delivery settings.
- Entry-point test: `tests/routes/watchlists-email.tcs-126.test.ts` sets email through the existing PATCH route, runs the cron and reads the fake outbox.

## Tables looked at

- none: this plan adds no table. It reuses `deliveries`, `send_counters`, `sources` (row `mail`) and `settings`.

## Shared files

- `src/app.ts`: one route mount line next to the other `/v1/*` mounts.
- `src/cron/run.ts`: one try/catch block after the sweep.
- `docs/API.md`, `docs/RETENTION.md`, `docs/OPERATING.md`: no per-file folder exists; a few lines each in sorted place.
- `tests/worker/migrations.tcs-1.test.ts`: whole-list `toEqual` of migration names; a new file cannot change it. Insert one name in sorted place.
- `tests/routes/webhooks-plan.tcs-11.test.ts`: the probe value only (see Tests that must change).

## Sibling claims (not touched)

- none (claims directory is empty).

## Failure modes

- Decision rule: which rows the mail pass sends. Sends: pending due row of an unpaused email list (filter list; lockfile list). Does not send: webhook list row; poll list row; paused email list; list unsubscribed; list switched to webhook mid-pass (C1); row `delivered`; row `failed`; row `skipped` by age; 21st mail of a key in a UTC day; row whose key was deleted; GET of the unsubscribe link (no write); token of another list; token with one hex digit changed. Source: assumed (from the code on #132). Test: `tests/mail/alert.tcs-126.test.ts` and `tests/routes/unsubscribe.tcs-126.test.ts` assert each case.
- Exit paths: not configured → no write, rows stay pending; capped → rows pending at next UTC midnight, counters unchanged; send throws → counters refunded, rows pending at backoff, `attempt + 1`; last backoff step → `failed`; success → `delivered`, counters moved by 1. Test: alert test cases "cap", "retry", "not configured", "one email".
- Writer/reader round-trip: the unsubscribe token (writer `unsubscribeToken` in the mail footer, reader `verifyUnsubscribeToken` in the route); the `alert:<key>:<day>` window key (writer `reserveAlertSend`, reader the same and `refundAlertSend`). Test: alert test parses the token from the sent mail and POSTs it; cap test reads the window row back.
- Alert or freeze blast radius: `mail_alerts_not_configured` is at most 1 line per cron tick; `alert_cap_hit` at most 1 per list per tick (≤ 200); day-cap `sources.mail.last_warning` is 1 row. No freeze. Test: alert test counts console lines for one tick.
- Defaults in prod: the 5 rows as above (20 per key per day is the ticket's number; 200 lists, 100 items, 300 s lease, `https://tocsin.sh`). No list is email until a user sets it, so the first prod tick sends 0 mails. Test: alert-plan test pins row values equal to the code fallbacks.
- Status evidence: a row says `delivered` only after `send()` resolved, under the lease guard. Test: retry case asserts `delivered` count equals fake outbox count.

## System invariants

(a) Cross-run state: `deliveries` (unique `(watchlist_id, advisory_id)`) is the exactly-once store; `send_counters` (key `window_key`) is the cap store; the lease is `status='sending'` plus `next_at`. KV `email:enqueue:after` is a rotation hint only.
(b) Side effect = one Resend send per list per tick. Success: rows `delivered`. Failure: refund, rows pending at backoff or `failed`, `last_error='mail_send'`. Not configured: nothing claimed or written, one alert line. Capped: pending until next UTC midnight, warning written. `delivered` is written only after `send()` resolved.
(c) Negative list: see Failure modes "Does not send"; tests cover each.
(d) Neighbors: ingest cron (own try/catch); webhook consumer (CLAIM guard); sweep (guard); deliveries retention (unchanged); `POST /v1/keys` (shares the `day:` window, E8); social and reencrypt lanes (no shared rows). #125 adds stack lists that read `delivery` the same way. TCS-130's migration 0038 is already on main; 0037 is reserved for this ticket.

## Requirements coverage

| # | Ticket words | Task | File | Test |
|---|---|---|---|---|
| 1 | "`delivery: \"email\"` on any watch list (filter lists, lockfile lists, stack lists)" | T2, T3 | src/watchlists/filter.ts, src/queue/enqueue.ts, src/queue/dependency-match.ts | tests/routes/watchlists-email.tcs-126.test.ts; tests/mail/alert.tcs-126.test.ts "enqueue" |
| 2 | "The address is the confirmed email of the API key owner; no other address is accepted" | T2, T6 | src/watchlists/filter.ts, src/mail/alerts.ts | watchlists-email: `email` field → 400; alert: only the key's email gets the mail |
| 3 | "`parseDelivery` …, the dependency-match read … and the enqueue pass learn the new mode" | T2, T3 | filter.ts, dependencies.ts, enqueue.ts, dependency-match.ts | alert "enqueue"; tests/mail/alert-plan.tcs-126.test.ts |
| 4 | "All matches of one list in one tick go into one email" | T6 | src/mail/alerts.ts | alert: 3 matches → 1 email with 3 items |
| 5 | "subject with the count and the worst severity; one line per advisory: product or package, the user's version, fixed version, severity, exploited, source link. Deterministic text, no LLM" | T4 | src/mail/alert-text.ts | tests/mail/alert-text.tcs-126.test.ts |
| 6 | "`deliveries` stays the exactly-once gate, one row per list and advisory" | T6 | src/mail/alerts.ts | alert: second tick sends 0 |
| 7 | "A failed send retries with the existing backoff and never sends 2 times" | T6 | src/mail/alerts.ts | alert "retry": fake outbox sees exactly 1 |
| 8 | "20 alert emails per key per day" | T1, T5 | migrations/0037_email_delivery.sql, src/mail/alert-caps.ts | alert "cap": 21st not sent, warning |
| 9 | "the existing `mail.daily_send_cap`" | T5 | src/mail/alert-caps.ts | alert "cap day": `mail_cap_day`, `sources.mail.last_warning` |
| 10 | "A capped send records a warning and stays queued for the next day" | T5 | src/mail/alerts.ts | alert: pending at next UTC midnight, sent after |
| 11 | "unsubscribe link (signed token, confirm page plus POST, never a state change on GET) that sets the list to `poll`" | T7 | src/mail/unsubscribe-token.ts, src/routes/unsubscribe.ts, site/unsubscribe.ts | tests/routes/unsubscribe.tcs-126.test.ts |
| 12 | "Mail goes through the existing seam (`src/mail/send.ts`, Resend). Tests use `MAIL_TRANSPORT=fake` with 0 network calls" | T6, T10 | src/mail/alerts.ts | tests/mail/alert-budget.tcs-126.test.ts |
| 13 | "CLI: `tocsin watch --email`" | T8 | packages/cli/src/watch-list.ts | tests/cli/watch-email.tcs-126.test.ts |
| 14 | "when the stack wave has merged, `tocsin stack watch --email`" | none (deferred) | — | none: #125 not merged; ASSUMPTIONS |
| 15 | "Docs through the generators" | T9 | docs/API.md, site/docs.generated.ts | `npm run gen:docs -- --check` |
| 16 | "a list with `delivery: \"webhook\"` sends no email" (negative) | T3, T6 | enqueue.ts, alerts.ts | alert "webhook": 0 mails, 1 queue message |
| 17 | "Budget test: the suite makes 0 calls to the mail vendor" | T10 | — | tests/mail/alert-budget.tcs-126.test.ts |
| 18 | Comment 7721004575: "Email proofs use an internal inbox" | T10, QA | — | all tests on the fake outbox; post-deploy proof in QA screens |
| 19 | Comment 7721004575: "The 30-day event age rule stays as it is" (negative) | T3 | enqueue.ts | alert: 40-day-old advisory → `skipped`, no mail |
| 20 | "After deploy: one real alert email arrives at an internal inbox and shows as delivered at the provider" | QA | — | post-deploy step, not a build step (QA screens) |

## Acceptance tests

- `tests/mail/alert.tcs-126.test.ts` (unique key, list and advisories per test): 3 matches → 1 email with 3 blocks to the key's email, rows `delivered`; lockfile email list → user's version from `affected_json`; key window at 20 → not sent, `mail_cap_key`, next UTC midnight, warn line; day window at cap on a unique future date → `mail_cap_day`, `sources.mail.last_warning`; failing mailer dep → pending at backoff[0], refund, then exactly 1 message, then still 1; webhook list → 0 mails, 1 queue message; email rows never claimed by `runQueue` nor selected by `SWEEP_SQL`; age rule → `skipped`; C1: list switched to webhook between list read and claim → 0 rows claimed, rows stay pending; not configured → nothing claimed, 1 alert line.
- `tests/mail/alert-text.tcs-126.test.ts`: subject `Tocsin: 3 new advisories for "<name>", worst: critical`; each field present; same input → same bytes; footer has the unsubscribe URL.
- `tests/routes/unsubscribe.tcs-126.test.ts`: GET valid → 200 form, list still `email`; POST → done page, list `poll`; POST again → same page; bad token → 400, unchanged; cross-origin POST → 403.
- `tests/routes/watchlists-email.tcs-126.test.ts`: create email → 201; PATCH webhook→email → 200, `webhook_url: null`; `email` field → 400; `webhook_url` with email → 400; cron tick mails the key's address.
- `tests/mail/alert-plan.tcs-126.test.ts`: 5,000 deliveries rows, 1,000 lists, with and without ANALYZE: new statements use the named indexes or primary keys; `SWEEP_SQL`, `CLAIM_SQL`, `DEPENDENCY_MATCH_SQL` have no bare SCAN of `deliveries`, `watchlists`, `watchlist_dependencies`; settings rows equal the code fallbacks.
- `tests/mail/alert-budget.tcs-126.test.ts`: fetch spy over a full run → 0 calls to `api.resend.com` and `api.mailchannels.net`; `src/mail/alerts.ts` has no vendor URL and imports only seam helpers.
- `tests/cli/watch-email.tcs-126.test.ts`: no default list → POST then PATCH, exit 0; existing list → PATCH only; no key → exit 2; PATCH 500 → exit 3; `--help` lists `--email`.

## QA screens

- `GET https://tocsin.sh/v1/unsubscribe?list=<id>&token=<token>` from a real alert mail, 1280 px and 375 px: confirm page shows, nothing changes; Confirm → done page; `GET /v1/watchlists/<id>` answers `delivery: "poll"`.
- `/docs#email-delivery` renders the new section.
- Post-deploy proof: an internal key whose email is an internal inbox, one internal list PATCHed to `email`, one cron tick with a match; the mail arrives and Resend shows it delivered. Never a client list or address.

## ASSUMPTIONS

- `tocsin stack watch --email` is not built: the ticket says "when the stack wave has merged", and #125 is open. Other reading: build it now, which needs code not on main.
- The unsubscribe HMAC key is derived by HKDF from the existing secret `WEBHOOK_KEK`: no new secret, no deploy step. Other reading: a new secret `MAIL_LINK_SECRET` with a `wrangler secret put` go-live step.
- Alert mail uses the existing sender row `mail.from_address`. Other reading: a new `alerts@` row.
- The `day:` window of `mail.daily_send_cap` is shared with key sign-up mail ("the existing `mail.daily_send_cap`"). Other reading: a separate alert day cap row.
- `api_keys.email` is the confirmed address. Keys made before TCS-64 had no confirm step (security NOTE on #132); this build does not gate them, because no column marks them. Other reading: add a confirmed marker and gate email delivery on it (a follow-up if the prod count is not 0).
- One mail holds at most 100 advisories (`mail.alerts_max_items`); more go next tick.
- Email delivery is not a plan gate ("Email alerts are free").
- A provider failure does not pause an email list.
- The rebuild reuses the reviewed #132 code and changes only C1 to C5.

## Design collision check (BH-5791)

Checked 12 listed and 0 derived symbols against main 95b9cb9ffacb..95b9cb9ffacb and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size

FILES: 18
LINES: 720
DIFF_KB: 95

KIND: feature
SIZE: L
