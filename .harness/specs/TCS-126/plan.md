# TCS-126 plan: email delivery mode for watch lists (rollout #123, wave 3 of 6)

## Ticket state

- Issue #126, open, labeled `ai-build`. The body is the spec. One comment, by liorwn (#issuecomment-7721004575, 2026-12-15T02:21:06Z). It ADDS the rollout's shared rules. It does not narrow or reverse the body.
- The body has no `Blocked-by:` line. No open PR for TCS-126. No remote branch `ticket/tcs-126` with work (the only `tcs-12*` head is the old `ticket/tcs-12`).
- ALREADY ON MAIN? `git log origin/main --since=2026-12-15T02:20:36Z` shows only e3b59e5 (TCS-111, launch-check). Nothing on main adds `delivery = 'email'`, `parseDelivery` email support or an alert mail. Nothing is done yet.
- No sibling claims in `/root/harness/state/claims/tocsin/` (directory empty). No open PRs on the repo.

## Spec changes from comments

- 7721004575 — liorwn — adds the rollout rules to this wave: email alerts are free and capped at 20 alert emails per key per day (already in the body; delivered by T5/T6); "No test and no production proof writes to a client-visible surface. Email proofs use an internal inbox" (delivered by T10 tests on the fake transport, and the post-deploy proof goes to an internal inbox, see QA screens); "Each wave updates its own user-facing surfaces through the generators and never edits a generated file by hand" (delivered by T9); repo iron rules (additive schema, indexes plus EXPLAIN proof, knobs as DB rows, dedup before a metered call, no LLM) (delivered by T1, T5, T6, T10). The comment's rule "Each wave starts by fetching its live upstream feed once" does not apply: this wave reads no upstream feed. No scope is removed.

## Scope

1. `delivery: "email"` is a third delivery mode on every watch list (filter lists and lockfile lists; stack lists arrive with #125 and use the same column). The recipient is always `api_keys.email` of the key that owns the list. A key exists only after its email link was confirmed (`src/routes/keys.ts` `consume`), so that column is the confirmed address. No other address is accepted.
2. All due matches of one list in one cron tick go into ONE plain-text email. Subject: count plus worst severity. One line block per advisory: product or package, the user's version, fixed version, severity, exploited, source link. Deterministic text, no LLM.
3. `deliveries` stays the exactly-once gate (one row per list and advisory). A failed send goes back to `pending` with `webhooks.backoff_seconds` and is never sent twice.
4. Caps as settings rows, counted in `send_counters`: 20 alert emails per key per UTC day (`mail.alerts_per_key_per_day`) and the existing `mail.daily_send_cap`. A capped send writes a warning and the rows wait until the next UTC day.
5. Every alert email carries an unsubscribe link: signed token, a GET confirm page that writes nothing, a POST that sets the list to `poll`.
6. Mail goes only through the existing seam `getMailer()` (`src/mail/send.ts`, Resend in prod). Tests use `MAIL_TRANSPORT=fake`.
7. CLI: `tocsin watch --email`. Docs through `npm run gen:docs` (and `gen:skills` if the skill text changes).

Out of scope (ticket): other recipient addresses, digests longer than one tick, HTML templates. Also out: `tocsin stack watch --email`, because the stack wave (#125) is open and not merged (see ASSUMPTIONS).

## Design

### Data flow (no new table)

- Enqueue (filter lists, `src/queue/enqueue.ts`): today `enqueueDeliveries` reads `WEBHOOK_LISTS_SQL` (`delivery = 'webhook'`). Add a second list read `EMAIL_LISTS_SQL` (same SQL with `delivery = 'email'`, same index `idx_watchlists_delivery (delivery, id)`) with its own KV rotation key `email:enqueue:after`. Refactor the per-list loop into one function that both modes call. The insert, skipped and cursor statements are unchanged except the cursor update guard `AND delivery = 'webhook'` becomes `AND delivery = ?` (bound). For an email list the pass writes `pending` rows and sends NO queue message. `WEBHOOK_LISTS_SQL` keeps its exact text, so the TCS-11 and TCS-37 plan tests stay as they are.
- Dependency match (`src/watchlists/dependencies.ts`, `src/queue/dependency-match.ts`): `DEPENDENCY_MATCH_SQL` filter `w.delivery = 'webhook'` becomes `w.delivery IN ('webhook', 'email')` and selects `w.delivery`. The `(ecosystem, name)` keying does not change (rollout rule). `enqueueDependencyMatches` sends queue messages only for rows of webhook lists; email rows stay `pending` for the mail pass.
- Keep the webhook lane away from email rows:
  - `SWEEP_SQL` (`src/queue/enqueue.ts`) adds `AND NOT EXISTS (SELECT 1 FROM watchlists w WHERE w.id = deliveries.watchlist_id AND w.delivery = 'email')`, so the sweep never queues an email row.
  - `CLAIM_SQL` (`src/queue/run.ts`) adds the same `NOT EXISTS` email guard. An in-flight message for a list that just switched webhook→email claims nothing and makes no POST. The row then goes out by email.
- Mail pass, new `sendAlertEmails(env, now)` in `src/mail/alerts.ts`. It runs in the ingest cron after `sweepDeliveries` (`src/cron/run.ts`), in its own try/catch like the other lanes:
  1. Read knobs in parallel (one `Promise.all`): `mail.provider`, `mail.from_address`, `mail.daily_send_cap`, `mail.alerts_per_key_per_day`, `mail.alerts_lists_per_tick`, `mail.alerts_max_items`, `mail.alerts_lease_seconds`, `mail.unsubscribe_base_url`, `webhooks.backoff_seconds`. Build the mailer with `getMailer()` and the unsubscribe key (from `WEBHOOK_KEK`, see below). If either is missing: one `console.error` alert `mail_alerts_not_configured`, no claim, no send, rows stay `pending`. Return.
  2. `ALERT_LISTS_SQL`: the email lists with due rows, bounded by `mail.alerts_lists_per_tick`:
     `SELECT DISTINCT d.watchlist_id FROM deliveries d WHERE d.status = 'pending' AND d.next_at <= ?1 AND d.watchlist_id IN (SELECT id FROM watchlists WHERE delivery = 'email' AND paused_at IS NULL) LIMIT ?2`
     It reads `idx_deliveries_status_next_at` (range on due pending rows) and `idx_watchlists_delivery`.
  3. Per list, sequential (one D1 transaction each; bounded by the lists cap):
     a. One batch: claim and read. `ALERT_CLAIM_SQL` moves at most `mail.alerts_max_items` due rows (`status IN ('pending','sending') AND next_at <= now`, oldest cursor first) to `sending` with `next_at = lease`, `RETURNING advisory_id, attempt, affected_json`. Then `ALERT_LOAD_SQL`: the list row (`name`, `filter_json`, `key_id`) joined to `api_keys.email`, by primary keys. New index `idx_deliveries_watchlist_status_next_at (watchlist_id, status, next_at)` serves the claim.
     b. 0 rows claimed: next list.
     c. Reserve the caps (dedup before spend): `reserveAlertSend()` in `src/mail/alert-caps.ts` moves two `send_counters` windows by 1 in one transaction, or none: `alert:<key_id>:<YYYY-MM-DD>` against `mail.alerts_per_key_per_day`, and `day:<YYYY-MM-DD>` against `mail.daily_send_cap` (the same day row `POST /v1/keys` uses, so both share the cap). Same pattern as `src/mail/send-caps.ts` (INSERT … ON CONFLICT DO NOTHING, then a guarded UPDATE with an uncorrelated count of full rows, then a snapshot).
     d. Refused: put the claimed rows back to `pending` with `next_at` = the next UTC midnight, `last_error` = `mail_cap_key` or `mail_cap_day`, `attempt` unchanged, guarded by the lease. Log one warn line `{lane:"mail-alerts", warn:"alert_cap_hit", cap:"key"|"day", key_id, rows}`. For the day cap also write the `sources` row `mail` `last_warning` (existing `MAIL_WARNING_SQL` pattern) and one `alert: daily_send_cap_hit` error line. No send.
     e. Load the advisory docs of the claimed rows by primary key (`SELECT id, doc_json FROM advisories WHERE id IN (SELECT value FROM json_each(?))`). Build the text with `renderAlertEmail()` (`src/mail/alert-text.ts`).
     f. Send through the mailer. Success: one batch: rows → `delivered`, `delivered_at`, `attempt + 1`, `last_error = NULL`, guarded by the lease (`status = 'sending' AND next_at = lease AND advisory_id IN json_each(?)`); then `watchlists.last_delivery_at = now`, `last_delivery_code = NULL`. Failure (throw): refund the two windows (the mail did not go out), then each row → `pending` at `now + backoff[attempt]` with `attempt + 1`, `last_error = 'mail_send'`; a row past the last backoff step → `failed`. Guarded by the lease. An email list is never paused by a mail failure (a provider fault is ours, not the user's endpoint).
  4. One summary log line `{lane:"mail-alerts", lists, emails, rows, capped, send_errors}` (rows read and written, per the job rule).
- Write-vs-send order: claim (write) → reserve (write) → send → mark delivered. "Delivered without a send" is impossible: `delivered` is written only after `send()` resolved. A crash between send and the delivered write leaves the rows `sending`; the lease ends and the next tick sends them again. That is the same at-least-once window as the webhook lane, documented in docs/API.md.

### Email text (`src/mail/alert-text.ts`, pure, deterministic)

- Subject: `Tocsin: <n> new advisor(y|ies) for "<list name>", worst: <label>` (worst by the order critical > high > medium > low > unknown).
- Body: one block per advisory, sorted worst severity first, then advisory id:
  - `<ecosystem>/<component>` (product or package; a lockfile list uses `dependency.ecosystem dependency.name` from `affected_json`)
  - `your version: <v>`: lockfile list → each `affected_json[].dependency.version`; filter list with a runtime version (`filter.runtimes[ecosystem]`) → that value; else `not given`.
  - `fixed in: <affected_json[].fixed_in, else doc.fixed_versions joined, else "no fixed version listed">`
  - `severity: <label>[ (score)]`, `exploited: yes|no`
  - `source: <doc.sources[0].url>` and `advisory: https://tocsin.sh/advisories/<id>` only if that route exists in `src/routes/advisory.ts`; else the source link alone. Every value comes from the stored record (CLAUDE.md rule 10).
- Footer: why you get this mail (list name and id), and `Stop these emails: <base>/v1/unsubscribe?list=<id>&token=<token>`.
- No LLM. No De-AI wrapper needed: the text is a fixed template, not model output.

### Unsubscribe (`src/mail/unsubscribe-token.ts`, `src/routes/unsubscribe.ts`, `site/unsubscribe.ts`)

- Token = `v1.` + hex HMAC-SHA256(key, `unsubscribe:v1:<watchlist_id>`). The HMAC key is derived with HKDF-SHA256 from the raw bytes of the existing secret `WEBHOOK_KEK` (info `tocsin unsubscribe v1`), so no new secret and no new deploy step. No expiry. Verified in constant time.
- Router mounted at `/v1/unsubscribe` in `src/app.ts`, outside the `requireApiKey` watch list router, with `authIpRateLimit` in front.
  - `GET /v1/unsubscribe?list=&token=`: a valid token shows a Confirm page with a form POST. It writes nothing (a mail scanner that opens the link changes nothing). A bad token shows a 400 page. Headers as `PAGE_HEADERS` in keys.ts (no-store, no-referrer, DENY framing, noindex).
  - `POST /v1/unsubscribe` (form or JSON `{list, token}`): cross-origin form refused (403, same `crossOrigin` check as keys.ts). Bad token 400. Valid: `UPDATE watchlists SET delivery = 'poll', webhook_url = NULL, webhook_secret = NULL, webhook_secret_enc = NULL WHERE id = ? AND delivery = 'email'`. Answers a done page (form) or `{id, delivery:"poll"}` (JSON). A list already off email answers the same done page (idempotent), never an error that tells a stranger about the list.
  - Pending email rows of an unsubscribed list are never mailed: the mail pass reads email lists only. See edge case E2 for how they end.

### Watch list API (`src/watchlists/filter.ts`)

- `DeliverySetting` gains `{ delivery: "email"; webhook_url: null }`. `parseDelivery` accepts `"email"` (exact case). `webhook_url` with `email` is a 400 (`webhook_url is only for delivery webhook`). Any `email`, `email_to`, `to` or `address` field in the body is a 400 `email delivery goes to the confirmed email of the API key; no other address is accepted`. Error text for an unknown mode becomes `delivery must be poll, webhook or email`.
- `POST /v1/watchlists` and `PATCH /v1/watchlists/:id` in `src/routes/watchlists.ts` need no code change: the create SQL binds the delivery string; PATCH writes `webhook_url = NULL`, secret NULL, clears the pause. Email alerts are free: no plan gate (Lior, comment 7721004575: "Email alerts are free").

### Migration `migrations/0037_email_delivery.sql` (additive only)

- `CREATE INDEX IF NOT EXISTS idx_deliveries_watchlist_status_next_at ON deliveries (watchlist_id, status, next_at);` — serves `ALERT_CLAIM_SQL` and the cap-release and result writes. Not a left prefix of `idx_deliveries_watchlist_cursor`. Header carries its EXPLAIN at seeded volume.
- Settings rows (INSERT OR IGNORE): `mail.alerts_per_key_per_day` = 20, `mail.alerts_lists_per_tick` = 200, `mail.alerts_max_items` = 100, `mail.alerts_lease_seconds` = 300, `mail.unsubscribe_base_url` = `https://tocsin.sh`. Each has a `FALLBACK_*` constant in `src/mail/alerts.ts` with a comment that names the row.
- No new table, so no RLS question (D1, not Supabase) and no new retention job: `deliveries` rows of email lists fall under the existing deliveries retention and list deletion; the new `alert:<key>:<day>` windows fall under the existing `send_counters` retention (2 days).
- Migration number: 0037 is next on main. A sibling wave (#124, #125) may take 0037 first; the builder renumbers on rebase (the file name is the only change).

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
- `site/docs.generated.ts` (generated by `npm run gen:docs`, never by hand)
- `docs/RETENTION.md` (one line in the `send_counters` and `deliveries` sections; settings row count in the settings section)
- `docs/OPERATING.md` (the new `mail.*` rows in its settings table, sorted place)
- `tests/mail/alert.tcs-126.test.ts` (new)
- `tests/mail/alert-plan.tcs-126.test.ts` (new)
- `tests/mail/alert-text.tcs-126.test.ts` (new)
- `tests/routes/unsubscribe.tcs-126.test.ts` (new)
- `tests/routes/watchlists-email.tcs-126.test.ts` (new)
- `tests/mail/alert-budget.tcs-126.test.ts` (new)
- `tests/cli/watch-email.tcs-126.test.ts` (new)

## Verify (run, not edited)

- `npm test`, `npm run typecheck`, `npm run gen:docs -- --check`, `npm run gen:skills -- --check`
- Regression risk (existing suites, not edited): `tests/routes/deliveries.tcs-11.test.ts` (plans on `SWEEP_SQL`, `CLAIM_SQL`, `WEBHOOK_LISTS_SQL`, `buildEnqueueStatements`), `tests/queue/*.tcs-11.test.ts`, `tests/queue/*.tcs-82.test.ts`, `tests/watch/dependency-match.tcs-37.test.ts`, `tests/watch/lockfile-plan.tcs-37.test.ts` (plan on `DEPENDENCY_MATCH_SQL`), `tests/routes/watchlists*.tcs-8.test.ts`, `tests/routes/keys-budget.tcs-64.test.ts`, `tests/cli/watch-upload.tcs-37.test.ts`, the docs project (docs/API.md blocks), `tests/worker/migrations.tcs-1.test.ts`.

## Tests that must change

None. `WEBHOOK_LISTS_SQL` keeps its text. `SWEEP_SQL`, `CLAIM_SQL` and `DEPENDENCY_MATCH_SQL` gain a guard; the existing plan tests assert index use and no bare scan, which the guard keeps (the guard is a primary-key probe of `watchlists`). If a TCS-11/TCS-37 test pins an error string `delivery must be poll or webhook`, grep found none. If one breaks anyway, the builder lists it here and in the PR body as a TEST-CHANGE line.

## Changed symbols

- format `migrations/0037_email_delivery.sql`: new index and 5 settings rows.
- function `parseDelivery`: accepts `email`; refuses any address field.
- function `enqueueDeliveries`: also runs email lists; no queue message for them.
- function `buildEnqueueStatements`: cursor update guard binds the delivery mode. callers: `enqueueDeliveries` and the TCS-11 plan test (it passes the same params shape; the builder keeps the param list order with the mode appended last so the test still binds; if not, the test is listed above).
- function `enqueueDependencyMatches`: email rows get no queue message.
- format `DEPENDENCY_MATCH_SQL`: `delivery IN ('webhook','email')`, selects `w.delivery`.
- format `SWEEP_SQL`: excludes email lists.
- format `CLAIM_SQL`: excludes email lists.
- function `sendAlertEmails` (new), `renderAlertEmail` (new), `reserveAlertSend` / `refundAlertSend` (new), `unsubscribeToken` / `verifyUnsubscribeToken` (new).
- route `GET /v1/unsubscribe`, route `POST /v1/unsubscribe` (new).
- function `runCron`: calls `sendAlertEmails` after the sweep.
- verb `tocsin watch --email` (new flag).

## Tasks

T1. Migration 0037: index plus 5 settings rows.
VALIDATE: `npm run migrate:local` exits 0, and `npm test -- tests/mail/alert-plan.tcs-126.test.ts` shows the claim on `idx_deliveries_watchlist_status_next_at`.
SATISFIES: "Caps as `settings` rows" and repo iron rule 2 (indexes plus EXPLAIN proof).

T2. `parseDelivery` and `DeliverySetting` learn `email`; any address field is refused.
VALIDATE: `npm test -- tests/routes/watchlists-email.tcs-126.test.ts` (create with email → 201 `delivery:"email"`; PATCH to email → 200; body with `email:"x@y.z"` → 400; `webhook_url` with email → 400).
SATISFIES: "`delivery: \"email\"` on any watch list … The address is the confirmed email of the API key owner; no other address is accepted. `parseDelivery` … learn[s] the new mode."

T3. Enqueue and dependency match write email rows and send no queue message for them; sweep and claim skip email lists.
VALIDATE: `npm test -- tests/mail/alert.tcs-126.test.ts -t "enqueue"` (a filter email list and a lockfile email list get `pending` rows and the DELIVERIES queue gets 0 messages for them); `npm test -- tests/routes/deliveries.tcs-11.test.ts tests/watch/` stays green.
SATISFIES: "the dependency-match read (`src/watchlists/dependencies.ts`, today `delivery='webhook'`) and the enqueue pass learn the new mode."

T4. `renderAlertEmail`: subject with count and worst severity; one block per advisory with product or package, user's version, fixed version, severity, exploited, source link; unsubscribe footer.
VALIDATE: `npm test -- tests/mail/alert-text.tcs-126.test.ts`.
SATISFIES: "All matches of one list in one tick go into one email (subject with the count and the worst severity; one line per advisory: product or package, the user's version, fixed version, severity, exploited, source link). Deterministic text, no LLM."

T5. `reserveAlertSend` / `refundAlertSend`: two windows in `send_counters`, atomic.
VALIDATE: `npm test -- tests/mail/alert.tcs-126.test.ts -t "cap"` (21st email of a key in a day not sent, rows `pending` with `last_error = 'mail_cap_key'` and `next_at` = next UTC midnight, warn line logged; day cap at `mail.daily_send_cap` refuses and writes the `sources.mail` warning).
SATISFIES: "Caps as `settings` rows, counted in `send_counters`: 20 alert emails per key per day, and the existing `mail.daily_send_cap`. A capped send records a warning and stays queued for the next day."

T6. `sendAlertEmails`: claim, reserve, send through `getMailer`, mark delivered, retry with `webhooks.backoff_seconds`; cron wiring.
VALIDATE: `npm test -- tests/mail/alert.tcs-126.test.ts -t "one email|retry|webhook"`.
SATISFIES: "`deliveries` stays the exactly-once gate … A failed send retries with the existing backoff and never sends 2 times." and "Mail goes through the existing seam (`src/mail/send.ts`, Resend)."

T7. Unsubscribe token, routes and pages.
VALIDATE: `npm test -- tests/routes/unsubscribe.tcs-126.test.ts` (GET valid token → 200 page, list still `email`; POST → list `poll`; bad token → 400, nothing changes; cross-origin form POST → 403).
SATISFIES: "Every alert email has an unsubscribe link (signed token, confirm page plus POST, never a state change on GET) that sets the list to `poll`."

T8. CLI `tocsin watch --email`: finds or makes the `default` list, PATCHes `delivery: "email"`, prints `email alerts on for watch list default (<id>); they go to the email of your API key`. Exit 0 ok, 2 no key, 3 API failure. `--upload --email` uploads first, then sets email. USAGE text lists the flag.
VALIDATE: `npm test -- tests/cli/watch-email.tcs-126.test.ts`.
SATISFIES: "CLI: `tocsin watch --email`".

T9. Docs: docs/API.md (an "Email delivery" section next to "Webhook delivery": mode, recipient rule, one mail per tick, caps, unsubscribe, the at-least-once window, the `last_error` values `mail_cap_key`, `mail_cap_day`, `mail_send`; the route table rows for `/v1/unsubscribe`; the PATCH row says `poll`, `webhook` or `email`), then `npm run gen:docs`. packages/cli/README.md: the `--email` flag. docs/RETENTION.md and docs/OPERATING.md: the new rows. skills/tocsin/SKILL.md has no delivery text today, so gen:skills only runs as a check.
VALIDATE: `npm run gen:docs -- --check && npm run gen:skills -- --check` exit 0; `grep -n "delivery.*email" docs/API.md site/docs.generated.ts` shows the section in both.
SATISFIES: "Docs through the generators." and comment 7721004575 "never edits a generated file by hand".

T10. Budget and plan tests.
VALIDATE: `npm test -- tests/mail/alert-budget.tcs-126.test.ts tests/mail/alert-plan.tcs-126.test.ts`.
SATISFIES: "Budget test: the suite makes 0 calls to the mail vendor." and iron rule 2 (EXPLAIN proof on every new query).

## Edge cases

- E1. List switched webhook→email with `pending` webhook rows: the claim guard makes the webhook consumer skip them; the mail pass sends them in the next tick.
- E2. List switched email→poll (PATCH or unsubscribe) with `pending` email rows: the mail pass no longer reads the list. The sweep now sees a non-email list and re-queues the rows; the webhook consumer's LOAD finds `delivery != 'webhook'` and marks them `failed` with "list missing or not a webhook list". That is today's behavior for a webhook→poll switch, so nothing is sent. Accepted, written in docs.
- E3. Key deleted by retention: its lists and deliveries rows go in the same transaction (existing). The load join to `api_keys` returns no row → rows → `failed`, `last_error = 'no_recipient'`, nothing sent.
- E4. More than `mail.alerts_max_items` due rows in one list: the first 100 (oldest cursor) go in this tick's mail, the rest in the next tick's mail. Each mail still counts once against the cap.
- E5. Two cron ticks overlap: the lease claim gives each row to one tick only.
- E6. `WEBHOOK_KEK` unset or bad, or the mailer is null (no `RESEND_API_KEY`): no claim, no send, one alert line per tick, rows wait `pending`.
- E7. A row past the last backoff step → `failed`, `last_error = 'mail_send'`, never sent again.
- E8. Day cap shared with `POST /v1/keys`: alert mail can fill `mail.daily_send_cap` and make key sign-up answer 503 for the rest of the day. At 20 per key and 500 per day, 25 keys at the cap fill it. Accepted as the ticket says "the existing `mail.daily_send_cap`"; written in ASSUMPTIONS and docs/OPERATING.md.
- E9. A filter email list with an empty filter would match every advisory: up to `webhooks.enqueue_per_list` rows per tick in one mail, and at most 20 mails a day. Same exposure as a webhook list today.

## Iron laws that bite

- Sortable headers, list-over-cards, drill-down, mobile: the only UI is two small static pages (confirm and done) built like `site/keys.ts`; no table. They render at 375 px with no horizontal scroll (checked in the route test by markup only; see QA).
- DB-driven config: 5 new `mail.*` rows plus reads of `mail.daily_send_cap`, `mail.provider`, `mail.from_address`, `webhooks.backoff_seconds`. Each code constant is a commented fallback.
- Indexes and EXPLAIN: one new index; every new statement has an EXPLAIN assertion at seeded volume (T10).
- No per-row correlated subquery over a large table: `ALERT_LISTS_SQL` uses an uncorrelated `IN (SELECT id FROM watchlists …)`; the `NOT EXISTS` guards in SWEEP/CLAIM are a primary-key probe per row already being read (the same shape as the existing `paused_at` guard).
- Retention: no new table. Existing deliveries and send_counters retention cover the new rows (T9 documents it).
- RLS: not Supabase (D1). n/a.
- De-AI: the mail is a fixed template, no model output.
- Dedup before spend: `deliveries` claim (exactly-once row) plus the `send_counters` reserve run BEFORE the metered Resend call. A refused reserve sends nothing. A failed send refunds the reserve.
- Scalable tests: the seam is `src/mail/send.ts`; the fake is `src/mail/fake.ts` (KV outbox, `FAKE_FAIL_FROM` makes a send fail); the contract test is the existing `tests/contract/mail-resend.contract.tcs-97.test.ts` (no adapter change, so no new contract test). Every test seeds its own key, list and advisories with unique ids. Settings rows are global, so the failure test injects a failing mailer through a `deps` parameter of `sendAlertEmails` (`{ mailer?, now }`, like `QueueDeps`) and never edits a shared settings row.
- Hardcoded knobs: none new without a row.
- Model id: none.

## build-discipline rules that bite

- Per-ticket test files only (all tests above are new `*.tcs-126.*` files).
- Generated files only through `gen:docs` / `gen:skills`.
- One heavy check at a time; no background test runs.
- `docs/RETENTION.md` is a listed rebase hotspot: add the lines in their sorted place, no end-of-file append.

## Performance (job and routes)

Reads of `sendAlertEmails` per tick:
1. Knobs: 9 settings reads in one `Promise.all` (parallel).
2. `ALERT_LISTS_SQL`: 1 statement, `idx_deliveries_status_next_at` + `idx_watchlists_delivery`.
3. Per list (sequential, at most `mail.alerts_lists_per_tick` = 200): 1 batch (claim + load, 2 statements), 1 reserve batch (3 statements), 1 docs read, 1 result batch (2 statements). About 7 statements per list; 1 + 7×lists per tick. Sequential on purpose: each list is its own transaction and D1 runs one statement at a time.
Unsubscribe routes: 0 reads on GET (token check is pure crypto), 1 UPDATE by primary key on POST.

12-month row counts (assumed from TCS-11 sizing): `deliveries` past 100k rows (every list match); `watchlists` about 25 per key, under 100k; `send_counters` bounded by 2-day retention; `api_keys` under 100k. Every read on `deliveries` is an index range or a primary-key probe, bounded by a LIMIT knob. No list screen, so no payload budget.

## Entry points

- API `POST /v1/watchlists` and `PATCH /v1/watchlists/:id`: touched (new mode value, T2).
- CLI `tocsin watch`: touched (`--email`, T8).
- docs page `/docs` (generated from docs/API.md): touched (T9).
- MCP server (`workers/mcp`): no change, because it exposes no watch list create or delivery tool today.
- Skill text (`skills/tocsin/SKILL.md`): no change, because it does not describe delivery modes.
- Site landing and status pages: no change, because they show no delivery settings.
- Acceptance test from an existing entry point: `tests/routes/watchlists-email.tcs-126.test.ts` sets email through the existing PATCH route, then runs the cron and reads the fake outbox.

## Tables looked at

- none: this plan adds no table. It adds one index on `deliveries` and settings rows. It reuses `deliveries` (exactly-once gate), `send_counters` (caps), `sources` row `mail` (warning), `settings`.

## Shared files

- `src/app.ts`: one route mount line, in place next to the other `/v1/*` mounts.
- `src/cron/run.ts`: one try/catch block after the sweep.
- `docs/RETENTION.md`, `docs/OPERATING.md`, `docs/API.md`: the repo has no per-file folder for these; at most a few lines each in their sorted place.
- `tests/worker/migrations.tcs-1.test.ts`: its "applies every migration" test pins the exact, ordered list of `migrations/*.sql` names with `toEqual`. The new `migrations/0037_email_delivery.sql` makes that list one longer, so the only edit is to append `"0037_email_delivery.sql"` at the end of that array. A new file cannot do this, because the assertion is a whole-list equality in this file. No other line in the file changes.

## Sibling claims (not touched)

- none (claims directory is empty).

## System invariants

(a) Cross-run state: `deliveries` (natural key `(watchlist_id, advisory_id)`) is the exactly-once store; `send_counters` (key `window_key`) is the cap store; the lease in `deliveries.next_at` with `status = 'sending'` is the claim. No config-JSON state. KV `email:enqueue:after` is a rotation hint only, as `webhooks:enqueue:after` is.
(b) Side effect = one Resend send per list per tick. Success: rows `delivered` with `delivered_at`, list `last_delivery_at`. Failure: rows `pending` at the next backoff (or `failed` after the last step), reserve refunded, `last_error = 'mail_send'`. Not configured (no mailer or no KEK): nothing claimed, nothing written, one alert line. Capped: rows `pending` until next UTC midnight, `last_error` names the cap, warning written. `delivered` is written only after `send()` resolved.
(c) Negative list (must NOT send an email): a `webhook` list; a `poll` list; a list that was unsubscribed; a paused email list; a row already `delivered`; a row already `failed`; a `skipped` (aged) row; the 21st mail of a key in one UTC day; a row of a list whose key was deleted; any address other than `api_keys.email` (refused at parse); a GET of the unsubscribe link (must not change `delivery`); a token for another list id; a token with one changed hex digit. Tests in T2, T5, T6, T7 cover each.
(d) Neighbors: the ingest cron (runs the pass after sweep, own try/catch, cannot fail ingest); the webhook queue consumer (CLAIM guard keeps it off email rows); the sweep (guard); the deliveries retention (unchanged; only `skipped` rows by age); `POST /v1/keys` (shares the `day:` window of `mail.daily_send_cap`, see E8); the social lane and the reencrypt lane (no shared rows). Siblings #124/#125/#127-#129 may also add migration 0037 (renumber on rebase) and #125 will add stack lists that read `delivery` the same way.

## Requirements coverage

| # | Ticket words | Task | File | Test |
|---|---|---|---|---|
| 1 | "`delivery: \"email\"` on any watch list (filter lists, lockfile lists, stack lists)" | T2, T3 | src/watchlists/filter.ts, src/queue/enqueue.ts, src/queue/dependency-match.ts | tests/routes/watchlists-email.tcs-126.test.ts; tests/mail/alert.tcs-126.test.ts "enqueue" (filter list and lockfile list) |
| 2 | "The address is the confirmed email of the API key owner; no other address is accepted" | T2, T6 | src/watchlists/filter.ts, src/mail/alerts.ts | watchlists-email test: body with `email` → 400; alert test: outbox of the key's email holds the mail, no other outbox does |
| 3 | "`parseDelivery` …, the dependency-match read (… today `delivery='webhook'`) and the enqueue pass learn the new mode" | T2, T3 | filter.ts, dependencies.ts, enqueue.ts, dependency-match.ts | alert test "enqueue"; tests/mail/alert-plan.tcs-126.test.ts (DEPENDENCY_MATCH_SQL still on its index) |
| 4 | "All matches of one list in one tick go into one email" | T6 | src/mail/alerts.ts | alert test: 3 matches in one tick → 1 email with 3 items |
| 5 | "subject with the count and the worst severity; one line per advisory: product or package, the user's version, fixed version, severity, exploited, source link. Deterministic text, no LLM" | T4 | src/mail/alert-text.ts | tests/mail/alert-text.tcs-126.test.ts (each field, same input twice → same bytes) |
| 6 | "`deliveries` stays the exactly-once gate, one row per list and advisory" | T6 | src/mail/alerts.ts | alert test: a second tick sends 0 mails; rows `delivered` |
| 7 | "A failed send retries with the existing backoff and never sends 2 times" | T6 | src/mail/alerts.ts | alert test: first send fails (failing mailer dep), row `pending` at `backoff[0]`; next due tick → fake outbox has exactly 1 message; a third tick sends 0 |
| 8 | "20 alert emails per key per day" | T1, T5 | migration 0037, src/mail/alert-caps.ts | alert test: 21st alert email of a key in a day not sent, warning recorded (`last_error = 'mail_cap_key'`, warn line) |
| 9 | "and the existing `mail.daily_send_cap`" | T5 | src/mail/alert-caps.ts | alert test: day window at cap → not sent, `last_error = 'mail_cap_day'`, `sources.mail.last_warning` set |
| 10 | "A capped send records a warning and stays queued for the next day" | T5 | src/mail/alerts.ts | alert test: capped rows `pending`, `next_at` = next UTC midnight; a tick after that sends them |
| 11 | "unsubscribe link (signed token, confirm page plus POST, never a state change on GET) that sets the list to `poll`" | T7 | src/mail/unsubscribe-token.ts, src/routes/unsubscribe.ts, site/unsubscribe.ts | tests/routes/unsubscribe.tcs-126.test.ts; alert test: the mail text holds a link whose token verifies |
| 12 | "Mail goes through the existing seam (`src/mail/send.ts`, Resend). Tests use `MAIL_TRANSPORT=fake` with 0 network calls" | T6, T10 | src/mail/alerts.ts | tests/mail/alert-budget.tcs-126.test.ts (fetch spy: 0 calls to api.resend.com / api.mailchannels.net over a full send; `src/mail/alerts.ts` source contains no vendor URL) |
| 13 | "CLI: `tocsin watch --email`" | T8 | packages/cli/src/*.ts | tests/cli/watch-email.tcs-126.test.ts |
| 14 | "when the stack wave has merged, `tocsin stack watch --email`" | none (deferred) | — | none: #125 is not merged; see ASSUMPTIONS |
| 15 | "Docs through the generators" | T9 | docs/API.md, site/docs.generated.ts | `npm run gen:docs -- --check` |
| 16 | "a list with `delivery: \"webhook\"` sends no email" (negative) | T3, T6 | enqueue.ts, alerts.ts | alert test: webhook list match → 0 mails, 1 queue message |
| 17 | "Budget test: the suite makes 0 calls to the mail vendor" | T10 | — | tests/mail/alert-budget.tcs-126.test.ts |
| 18 | Comment 7721004575: "Email proofs use an internal inbox"; "No test … writes to a client-visible surface" | T10, QA | — | all tests on the fake outbox; post-deploy proof to an internal inbox (QA screens) |
| 19 | Comment 7721004575: "The 30-day event age rule stays as it is" (negative: no change) | T3 | enqueue.ts | alert test: an advisory published 40 days before the list was made gets a `skipped` row and no mail |

## Acceptance tests

- `tests/mail/alert.tcs-126.test.ts` (api project, Miniflare D1 + KV fake outbox; each test seeds its own key `key_tcs126_<n>` with a unique email, its own list and its own advisories):
  1. 3 matching advisories in one tick on an email filter list → `sendAlertEmails` sends 1 email to the key's email; the email text has 3 advisory blocks; the 3 rows are `delivered`.
  2. A lockfile email list (stored dependency set) gets its match row from `enqueueDependencyMatches` and the mail shows the user's version from `affected_json`.
  3. Seed `send_counters` `alert:<key>:<day>` at 20 → the next mail is not sent; rows `pending`, `last_error = 'mail_cap_key'`, `next_at` = next UTC midnight; a warn line with `alert_cap_hit` was logged (console spy).
  4. Day window at `mail.daily_send_cap`: the day row is global, so this test injects `deps.now` on its own unique future date and seeds that `day:` row at the cap → not sent, `last_error = 'mail_cap_day'`, `sources.mail.last_warning` set.
  5. Failing mailer dep → rows `pending`, `attempt = 1`, `next_at = now + 60 s`, reserve refunded; a tick at `now + 61 s` with the fake → the outbox has exactly 1 message; one more tick → still 1.
  6. A webhook list with a match → 0 mails in any outbox, rows reach the DELIVERIES queue as before.
  7. A row of an email list is never claimed by `runQueue` (CLAIM guard) and never selected by `SWEEP_SQL`.
  8. Age rule unchanged: an old advisory → `skipped`, no mail.
- `tests/mail/alert-text.tcs-126.test.ts`: subject `Tocsin: 3 new advisories for "<name>", worst: critical`; each block has the package, `your version`, `fixed in`, `severity`, `exploited: yes`, `source: https://…`; the same input renders the same bytes twice; the footer has the unsubscribe URL.
- `tests/routes/unsubscribe.tcs-126.test.ts`: GET with a valid token → 200 HTML with a form, the list is still `email` after it; POST form → 200 done page, list `poll`; POST again → 200 same page; bad token (one hex digit changed, or another list's token) → 400, list unchanged; cross-origin form POST → 403.
- `tests/routes/watchlists-email.tcs-126.test.ts`: create with `delivery:"email"` → 201; PATCH webhook→email → 200 with `webhook_url: null` and the secret columns cleared; `{"delivery":"email","email":"other@example.com"}` → 400; `{"delivery":"email","webhook_url":"https://x"}` → 400; then a cron tick (`runCron` with a fake registry) mails the key's address (entry-point test).
- `tests/mail/alert-plan.tcs-126.test.ts`: on 5,000 deliveries rows and 1,000 lists, then ANALYZE: `ALERT_LISTS_SQL` uses `idx_deliveries_status_next_at`; `ALERT_CLAIM_SQL` uses `idx_deliveries_watchlist_status_next_at`; `ALERT_LOAD_SQL` and the result writes use primary keys; `EMAIL_LISTS_SQL` uses `idx_watchlists_delivery`; new `SWEEP_SQL`, `CLAIM_SQL`, `DEPENDENCY_MATCH_SQL` still have no bare SCAN of `deliveries`, `watchlists` or `watchlist_dependencies`.
- `tests/mail/alert-budget.tcs-126.test.ts`: a `fetch` spy over a full `sendAlertEmails` run records 0 calls to `api.resend.com` and `api.mailchannels.net`; the source of `src/mail/alerts.ts` has no vendor URL and imports only `getMailer` from the seam.
- `tests/cli/watch-email.tcs-126.test.ts`: with `TOCSIN_API_KEY` and a stub fetch: no default list → POST then PATCH `{"delivery":"email"}`, exit 0, prints the line; existing default list → PATCH only; no key → exit 2; PATCH 500 → exit 3; `--help` lists `--email`.

## QA screens

- `GET https://tocsin.sh/v1/unsubscribe?list=<id>&token=<token>` from a real alert mail at 1280 px and 375 px: the Confirm page shows, nothing changes; press Confirm: the done page shows; `GET /v1/watchlists/<id>` answers `delivery: "poll"`.
- `/docs#email-delivery` renders the new section.
- Post-deploy proof (ticket): with an internal key whose email is an internal inbox, PATCH one internal list to `email`, wait for a matching advisory or one cron tick, and confirm the mail arrives and shows as delivered in the Resend dashboard. Never a client list or client address.

## ASSUMPTIONS

- `tocsin stack watch --email` is not built here. The ticket says "when the stack wave has merged", and #125 is open. The other reading (build it now) would need code that does not exist on main.
- The unsubscribe HMAC key is derived (HKDF) from the existing secret `WEBHOOK_KEK`, so there is no new secret and no new deploy step. Other reading: a new secret `MAIL_LINK_SECRET`; then the PR body would list `wrangler secret put` as a go-live step. A KEK rotation makes old unsubscribe links invalid; the mail footer then still works for every new mail.
- Alert mail uses the existing sender row `mail.from_address` (`keys@tocsin.sh`). Other reading: a new `alerts@` address row; that needs no Resend change but is a new knob nobody asked for.
- The `day:` window of `mail.daily_send_cap` is shared by key sign-up mails and alert mails, as the ticket says "the existing `mail.daily_send_cap`". Other reading: a separate alert day cap row; that would not protect the Resend quota as one total.
- One mail holds at most `mail.alerts_max_items` (100) advisories; more matches in one tick go in the next tick's mail. The enqueue already caps a filter list at 100 rows per run, so this only bites a lockfile list with a flood.
- Email delivery is not a plan gate (no new `plans` column), because Lior's comment says "Email alerts are free".
- A provider failure does not pause an email list (pause is for a user's broken endpoint). The list's `consecutive_failures` is not touched by mail.
- A list switched from email to poll keeps its pending email rows; they end `failed` by the existing webhook consumer path and are never sent (E2).
- The capped warning is recorded on the row (`deliveries.last_error`, visible in `GET /v1/watchlists/:id/deliveries`) and in a log line; the global `sources.mail.last_warning` is written for the day cap only.

## Design collision check (BH-5791)

Checked 12 listed and 0 derived symbols against main e3b59e5f04c4..e3b59e5f04c4 and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size

FILES: 18
LINES: 700
DIFF_KB: 90

KIND: feature
SIZE: L
