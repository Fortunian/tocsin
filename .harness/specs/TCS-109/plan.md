# TCS-109 plan (round 3): Node pre-announcement abandoned after 10 reads; December 9 release missing

Ticket: Fortunian/tocsin#109 (labels ai-build, hotfix). Thread: 1 comment, #issuecomment-7636396281 (liorwn, 2026-12-11T22:06Z): "Box fault fixed: en_US.UTF-8 is now installed ... Rebuild this ticket now." It changes no scope. The body is the spec.
Base: origin/main 608b877. `git log origin/main --since=2026-12-11T20:46:47Z` gives no commit, and no commit touches src/ingest or migrations. Nothing of this ticket is on main. No open PR exists for TCS-109.
CodeGraph: not available on this box (CLI not installed, MCP server failed). The callers below come from grep.

## Rounds 1 and 2, and what this round does

Round 1 (`tocsin-TCS-109-202612112050`, branch `ticket/tcs-109`, commit c5df441) and round 2 (`tocsin-TCS-109-202612112140`, branch `ticket/tcs-109-r2`, commit `648f576`) built this design. Round 2 got VERDICT: APPROVE from the lead review, the security lens and the refute lens (TIER: 2), with NOTEs only. Both rounds stopped as `BUILD_DEFERRED` in prepr-verify: `HARNESS_LOCALE: could-not-run (locale en_US.UTF-8 not installed)`. That was a box defect. Comment 7636396281 says the box is fixed.

This round cherry-picks `648f576` (product code, tests, fixtures, docs) onto `ticket/tcs-109-r3`. It does not cherry-pick `bf01c5d` (the r2 spec commit). `git diff 608b877 648f576 | git apply --check` passes on this worktree (HEAD 608b877). Then it runs the full verification again on a box with the locale. The design does not change. I checked the root cause again against live data this session (below).

## Finding (re-verified this session, 2026-12-11 ~22:35Z)

The ticket blames the read cap. The read cap is real, but it is not the whole cause.

1. Parser. This session I ran `parseNodeSecurityPost` (src/ingest/node-runtime.ts:169) on the live pages. December 2026 and November 2026 both give 0 CVE headings and `isNodePreAnnouncement` = true. Both posts put each CVE heading in an `<h3>` under an `<h2>`. `htmlSections` (src/ingest/runtime-text.ts:35) splits only on `<h1>`/`<h2>`. The final post still holds "will release new versions", so `PRE_ANNOUNCE` matches. With an `<h1>`–`<h3>` split, December gives 17 rated CVE headings (fixed 22.24.0 / 24.24.0 / 26.15.0) and November gives 16 (fixed 22.23.5 / 24.22.3 / 26.13.1). The live dist index holds all 6 versions.
2. Read cap. `waitPending` (src/ingest/node-runtime.ts:365) writes terminal `empty` after `max_attempts` (10) reads.
3. Coverage. `coverageFor` (src/check/coverage.ts:63) calls a source complete when `coverage_since` is set. `coverage_since` is write-once (src/ingest/coverage.ts SET_COVERAGE_SQL), so a pending pre-announcement never makes node coverage partial.

The December row is the newest feed post. `selectDue` (node-runtime.ts:337) reads it again on every run. It stays `empty` because of cause 1. The ledger change alone would read it for 30 days and then mark it failed_terminal. The fix needs all three parts.

Live cross-check this session, `GET https://tocsin.sh/v1/status`: node-runtime `last_warning` = "december-2026-security-releases: pre-announcement with no release after 10 reads, not read again". `ledger` = {ok 23, empty 13, pending 11, failed_retrying 0, failed_terminal 3}. `coverage_since` = 2024-07-08T03:00:00Z. Node coverage `complete: true`.

Regression check of the `<h3>` split on all 50 "Security Release" feed posts (run by round 2 on its recordings; this session re-ran only Dec, Nov and the 9 fixtures, with the same result): Dec and Nov change from PRE to 17 and 16 rated headings. The 12 posts that parse to rated headings today give the same CVE lines. Eleven 2020–2022 posts, which are PRE today, show unrated `<h3>` CVE headings (`unparsed`, no advisory, one warning each). Two stay real pre-announcements (2019-12-18, 2021-08-31). All 9 recorded fixtures give the same output.

Recordings for the build (this box had egress; a build box may not): `/root/harness/builds/tocsin-TCS-109-202612112140/recordings/` holds `december-2026-security-releases.full.html` (sha256 4f7e8edc…f8f), `november-2026-security-releases.full.html` (a40b6cbd…18e), `vulnerability.xml`, `dist-index.json` (14a06218…18e) and `SHA256SUMS`. The round 1 fixtures were cut from the same December and dist recordings (equal sha256). The fixtures are already in `648f576`, so the build does not cut them again.

## Spec changes from comments

none

## Scope

1. The parser reads CVE headings in `<h3>` (Nov/Dec 2026 posts).
2. A pre-announcement has no read cap. It is read every `pending_recheck_minutes` (60, which is less than 24 h) until it holds a release. If it is older than `pre_announcement_max_days` (new knob, 30), it is `failed` with `next_check_at` NULL (= failed_terminal) and one warning.
3. While a recent pre-announcement is pending or abandoned, node coverage is `complete: false` in `/v1/status`, `/status` and the `/v1/check` `coverage` block.
4. Migration 0034 is a one-time repair. It sets Dec, Nov and the failed_terminal rows back to pending and due now, seeds the knob, and clears the stale warning.
5. The ledger table, its states and the `ok/empty/pending/failed_*` counts do not change.

Out of scope (ticket): KEV, `scripts/launch-check.sh`.

## Tasks

### T0. Bring the reviewed round 2 commit onto this branch
`git cherry-pick 648f576` onto `ticket/tcs-109-r3` (base 608b877; `git apply --check` of the diff passes). Do not cherry-pick `bf01c5d` or `05a0b30`, the spec commits: the harness writes this round's own spec. If a conflict occurs, stop and re-plan. Do not resolve it by hand.
VALIDATE: git diff --stat 608b877 HEAD -- src migrations tests docs | tail -1 (18 files changed) && npm run typecheck
SATISFIES: every Scope line below (T1–T6 are delivered by this commit; T0 brings it onto the branch)

### T1. Parser reads `<h3>` sections (in 648f576)
`src/ingest/runtime-text.ts`: the `htmlSections` regex is `/<h([123])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi`, and the comment names TCS-109. `NODE_PARSER_REV` stays "4" (A3). The recorded fixtures are `tests/fixtures/node-runtime/2026-12-09.tcs-109.html`, `2026-11-11.tcs-109.html`, `index-since-2026-11.tcs-109.json` and `README.tcs-109.md`.
VALIDATE: npx vitest run tests/ingest/node-runtime.tcs-109.test.ts -t "fixture"
SATISFIES: "A fixture of the real December 2026 post parses to 25 CVE ids with fixed versions for 22.x, 24.x and 26.x." and "The November post … may have the same gap. Check it."

### T2. A pre-announcement is never abandoned by a read count (in 648f576)
`src/ingest/node-runtime.ts`: `NODE_DEFAULTS.pre_announcement_max_days: 30` (seeded by 0034). `pending_old_recheck_minutes` is removed from the defaults (A6). `waitPending` does this:
- n = previous pending attempts + 1.
- If the post is older than `pre_announcement_max_days`, it writes `failed`, no next check, and `last_error` "<link>: pre-announcement with no release after <N> days". It writes one warning, and no warning when the row was already failed_terminal.
- Otherwise it writes `pending`, with next check = now + `pending_recheck_minutes`.
VALIDATE: npx vitest run tests/ingest/node-runtime.tcs-109.test.ts -t "pre-announcement"
SATISFIES: "A pre-announcement post is never abandoned by a read count. Keep reading it on each run (a backoff is fine, at most 24 h between reads) until the post contains a release, or until it is older than 30 days. Past 30 days, mark it `failed_terminal` with a warning."

### T3. Node coverage is not complete while a pre-announcement is pending or abandoned (in 648f576)
- `src/ingest/node-runtime-posts.ts`: `POST_SQL.preAnnouncementHold`, `LIMIT 1` on `idx_node_runtime_posts_state_next` (state IN ('pending','failed','empty')). It holds when a row is published within `retry_incomplete_days` (read from the node-runtime config row; the code fallback is bound) and the row is `pending` or has the marker ": pre-announcement with no release after ".
- `src/check/coverage.ts`: `CoverageRows.held?: string[]`; `coverageFor` makes a held source `complete: false` and keeps `since`. It adds `nodeHoldStatement`, `heldFrom`.
- `src/check/run.ts`: the hold statement goes in the same batch only when a node dependency is checked.
- `src/site/data.ts`: `loadStatus` with `coverage: true` adds the hold statement to the same batch.
VALIDATE: npx vitest run tests/routes/coverage-hold.tcs-109.test.ts
SATISFIES: "While any pre-announcement is pending or abandoned, node coverage in `/v1/status` and in the `coverage` block of `/v1/check` must not read `complete: true`."

### T4. One-time repair migration (in 648f576)
`migrations/0034_node_preannounce_repair.sql`, UPDATE statements only:
- Seed `pre_announcement_max_days` = 30 when absent.
- Set the Dec and Nov URLs, plus every `failed` row with NULL `next_check_at`, to `pending`, attempts 0, last_error NULL, due now (`%f` ISO format).
- Clear `sources.last_warning` for node-runtime only when it names the old read cap.
VALIDATE: npx vitest run tests/ingest/node-runtime.tcs-109.test.ts -t "repair migration" && npm run migrate:local
SATISFIES: "One-time repair (migration or ledger reset): put `december-2026-security-releases`, `november-2026-security-releases` and the 3 `failed_terminal` ledger rows back to pending so the next cron run reads them again."

### T5. Docs of the ledger rule (in 648f576)
`docs/RETENTION.md` (`node_runtime_posts` paragraph, edited in place) and `docs/BACKFILL.md` (lines 123–125, the pre-announcement rule) state the new rule. Round 2 listed it; this plan keeps it listed.
VALIDATE: grep -n "pre_announcement_max_days" docs/RETENTION.md docs/BACKFILL.md
SATISFIES: "Keep the existing ledger and its `ok/empty/pending/failed_*` counts." (the docs state the ledger rule that ships)

### T6. Existing tests whose premise this ticket changes (in 648f576)
Only the cases under `## Tests that must change` are edited. The PR body carries a TEST-CHANGE line for each case.
VALIDATE: npx vitest run tests/ingest/node-runtime-ledger.tcs-69.test.ts tests/ingest/node-runtime-walk.tcs-69.test.ts tests/worker/migrations.tcs-1.test.ts
SATISFIES: "A pre-announcement post is never abandoned by a read count." (the old cases pin the read cap and the weekly recheck that this ticket removes)

### T7. Full verification on this head
Run the suite, typecheck and the local migration on the r3 head, one at a time and in the foreground (BH-9288). Compare failures with base 608b877. Round 1 recorded 6 failures in 3 watch/queue files on base. If they recur, they are pre-existing: prove it with the same run on 608b877.
VALIDATE: npm run typecheck && npm test (failures equal to the base set; 0 failures in a node-runtime, coverage, status or migrations file)
SATISFIES: "A ticket is done when its acceptance tests fail before the change and pass after it." (repo CLAUDE.md verification contract)

## Files to touch

- src/ingest/runtime-text.ts
- src/ingest/node-runtime.ts
- src/ingest/node-runtime-posts.ts
- src/check/coverage.ts
- src/check/run.ts
- src/site/data.ts
- migrations/0034_node_preannounce_repair.sql (new)
- docs/RETENTION.md
- docs/BACKFILL.md
- tests/ingest/node-runtime.tcs-109.test.ts (new)
- tests/routes/coverage-hold.tcs-109.test.ts (new)
- tests/fixtures/node-runtime/2026-12-09.tcs-109.html (new, recorded)
- tests/fixtures/node-runtime/2026-11-11.tcs-109.html (new, recorded)
- tests/fixtures/node-runtime/index-since-2026-11.tcs-109.json (new, recorded)
- tests/fixtures/node-runtime/README.tcs-109.md (new)
- tests/ingest/node-runtime-ledger.tcs-69.test.ts
- tests/ingest/node-runtime-walk.tcs-69.test.ts
- tests/worker/migrations.tcs-1.test.ts

## Verify (run, not edited)

- npm test, npm run typecheck, npm run migrate:local
- tests/routes/status-coverage.tcs-32.test.ts, tests/check/coverage.tcs-32.test.ts, tests/routes/backfill-plan.tcs-32.test.ts, tests/routes/site-plan.tcs-10.test.ts, tests/routes/status-ledger.tcs-50.test.ts (coverage and status regression)
- tests/ingest/node-runtime.tcs-6.test.ts, tests/ingest/node-runtime.tcs-30.test.ts, tests/ingest/node-runtime-repro.tcs-30.test.ts, tests/ingest/node-history.tcs-32.test.ts, tests/ingest/node-runtime-posts-2025-2026.tcs-76.test.ts, tests/ingest/node-runtime-posts-repro.tcs-76.test.ts (parser regression)

## Tests that must change

- `tests/ingest/node-runtime-ledger.tcs-69.test.ts`: "pending cap: a pre-announcement that is not the newest post is empty after max_attempts reads" pins the read cap that this ticket removes. Now: still `pending` after 3 reads with `max_attempts: 3`, no warning.
- `tests/ingest/node-runtime-ledger.tcs-69.test.ts`: "pre-announcement old: … read again after pending_old_recheck_minutes (10080)" pins the weekly recheck of an old pre-announcement. Now: older than 30 days is failed_terminal on its first read and is not read again.
- `tests/ingest/node-runtime-ledger.tcs-69.test.ts`: "pending cap: the newest feed post in state empty is still read each run" pins that a legacy `empty` pre-announcement row stays `empty`. Now: it goes back to `pending` on its next read, and the release is still found.
- `tests/ingest/node-runtime-walk.tcs-69.test.ts`: `PRE_2019` `{ state: "pending" }` pins a pending 2019 pre-announcement. Now: `{ state: "failed", next_check_at: null }`.
- `tests/worker/migrations.tcs-1.test.ts`: `SEEDED_CONFIG["node-runtime"]` pins the seeded config JSON. Now: it has `"pre_announcement_max_days":30` from migration 0034.

```pr-body-requires
TEST-CHANGE: <- Tests that must change (one line per case above)
## ASSUMPTIONS <- plan ASSUMPTIONS (copied verbatim)
```

## Changed symbols

- function `htmlSections`: splits on `<h1>`, `<h2>` and `<h3>`. callers: `parseNodeSecurityPost` only (grep: src/ingest/node-runtime.ts:173; tests/ingest/node-runtime.tcs-6.test.ts:120 reads headings of a fixture with no `<h3>`).
- function `waitPending`: no read cap; a post older than `pre_announcement_max_days` becomes failed_terminal with one warning; otherwise pending after `pending_recheck_minutes`.
- format `NODE_DEFAULTS` (node-runtime `sources.config_json` keys): adds `pre_announcement_max_days`; removes `pending_old_recheck_minutes` from the code defaults (the DB key stays and is ignored).
- format `POST_SQL`: adds `preAnnouncementHold`.
- format `CoverageRows`: adds optional `held: string[]`.
- function `coverageFor`: a held source is `complete: false`. callers: `runCheck`, `loadStatus` (both updated); tests/check/coverage.tcs-32.test.ts calls it with no `held`, and the result is the same.
- function `nodeHoldStatement`, function `heldFrom`: new in src/check/coverage.ts.
- function `runCheck`: adds one statement to the same batch when a node dependency is checked.
- function `loadStatus`: adds one statement to the same batch with `coverage: true`. callers: GET /v1/status, GET /status; home and badge left alone: they do not pass `coverage`.
- format `migrations/0034_node_preannounce_repair.sql`: new migration.

## Design collisions

None: origin/main has no commit after 608b877. `gh pr list -R Fortunian/tocsin --state open` lists no open PR. The only other branches that touch these symbols are rounds 1 and 2 (`ticket/tcs-109`, `ticket/tcs-109-r2`), which this plan reuses.

## Sibling claims (not touched)

/root/harness/state/claims/tocsin/ is empty.

## Entry points

no user-facing entry point (cron and API change: the node-runtime cron writes; GET /v1/status, GET /status and POST /v1/check read the changed values; no new route, menu or screen).

## Tables looked at

- none: this plan adds no table and no column. `node_runtime_posts` keeps its CHECK states. "Abandoned" is `failed` with `next_check_at` NULL, which `toLedgerCounts` already reports as `failed_terminal`.

## Iron laws that apply (build-discipline)

- Additive-only schema (repo rule 1): 0034 holds only UPDATE statements. A new ledger state would need a CHECK rebuild, so none is added.
- Indexes and EXPLAIN (repo rule 2): the hold read uses `idx_node_runtime_posts_state_next`. A test asserts the EXPLAIN QUERY PLAN on 500 seeded rows. Rows in 12 months: `node_runtime_posts` about 62 (bounded by the feed), `sources` 12. Neither reaches 100k.
- Retention: no new growing table. `node_runtime_posts` stays "kept forever, bounded by the feed" (docs/RETENTION.md).
- Idempotent ingestion (rule 3) and exactly-once delivery (rule 4): unchanged. The re-read of Dec/Nov upserts on `(source, source_id)`. Deliveries stay keyed on `(watchlist_id, advisory_id)`.
- DB-driven knobs (rule 5, BH-7945): `pre_announcement_max_days` is a seed key in `sources.config_json`, with a code fallback that names migration 0034. The 24 h ceiling comes from the existing `pending_recheck_minutes` row (60). The hold window reads `retry_incomplete_days` from the same row and binds the code fallback.
- Dedup before spend (rule 7): no metered call. nodejs.org pages are free. A pending post costs at most 720 GETs (60 min for 30 days).
- Cheap reads (rule 8) and performance: /v1/status adds one `LIMIT 1` indexed statement (6 to 7) in the existing `db.batch`, so it stays one round trip. /v1/check adds it only with a node dependency. No loading.tsx applies (Workers API and server-rendered page).
- Facts with a link (rule 10): advisories come only from rated CVE headings, with the post URL as reference.
- UI rules (sortable headers, list over cards, drill-down), De-AI, model ids, vendor seams: no UI, no LLM, no new vendor client. Tests use `createRuntimeFake` and make 0 network calls.
- Social lane (TCS-106): Dec/Nov hold no `critical` rating, and `social.x.min_severity` is `critical`. The re-ingest posts nothing to X.

## Reproduction

REPRO: git checkout 648f576 -- tests/ingest/node-runtime.tcs-109.test.ts tests/routes/coverage-hold.tcs-109.test.ts tests/fixtures/node-runtime && npx vitest run tests/ingest/node-runtime.tcs-109.test.ts tests/routes/coverage-hold.tcs-109.test.ts (on base 608b877 source; round 2 red.txt: 17 of 25 cases fail, rc=1, including "december fixture" with 0 CVE headings found). Live evidence this session: the base parser on the live December page gives cves 0, unparsed 0, isNodePreAnnouncement true.
OBSERVED: the parser finds 0 CVE headings in the December and November 2026 posts and calls them pre-announcements. After 10 reads the row is terminal `empty`, with warning "pre-announcement with no release after 10 reads, not read again". `GET /v1/events/cve/CVE-2026-143941` is 404, and node coverage reads `complete: true`.
EXPECTED: 17 (Dec) and 16 (Nov) advisories are stored, and the ledger rows are `ok`. A pre-announcement stays pending until its release or 30 days. Node coverage is `complete: false` while a recent one waits.
ROOT CAUSE: src/ingest/runtime-text.ts:35 (`htmlSections` splits only on `<h1>`/`<h2>`); src/ingest/node-runtime.ts:365 (the read cap in `waitPending`); src/check/coverage.ts:63 (`complete` reads only the write-once `coverage_since`).
BLAST RADIUS: `htmlSections` → `parseNodeSecurityPost` → `normalizeNodePost`, `isNodePreAnnouncement`, `readOne` (node-runtime cron only). `coverageFor` → `runCheck` (POST /v1/check, MCP check tool through the same function) and `loadStatus` (GET /v1/status, GET /status). The home and badge `loadStatus` calls pass no `coverage` and do not change.

## System invariants

(a) Cross-run state: `node_runtime_posts` (PK `url`) stays the only per-post store. `sources.config_json` holds the knob. `sources.last_warning` keeps its rule: a run with no warning keeps the stored value. No new store.
(b) Side effects: the only external effect is a GET to nodejs.org. A row is `ok` only after `storeDocs` has upserted the advisories, which is the unchanged write order. A pending read writes `pending` with a next check and never `ok`.
(c) Hold matcher negatives (it gates the client-visible `complete` flag). These must NOT hold: an `ok` row; a recent `failed` incomplete-post row; a recent `empty` "no CVE headings" row; a pending row 400 days old; an abandoned row 400 days old. These must hold: a pending row 2 days old; a failed_terminal row with the new note, 40 days old; a legacy `empty` "after 10 reads" row, 5 days old. All are in coverage-hold.tcs-109.
(d) Neighbours: the node-runtime cron and `max_posts` (20 in prod): the repair makes at most 5 rows due at once. `selectDue`'s newest-post rule is unchanged. `hasUnreadRecent`/`markCoverage` are unchanged. The social lane does not post (no critical rating). Webhook enqueue sends the new advisories once per watch list (existing key).

## Requirements coverage

| Ticket words | Task | File | Test |
|---|---|---|---|
| "A pre-announcement post is never abandoned by a read count" | T2, T6 | src/ingest/node-runtime.ts | node-runtime.tcs-109 "pre-announcement: 11 reads then release"; tcs-69 "pending cap" (changed) |
| "Keep reading it on each run (a backoff is fine, at most 24 h between reads)" | T2 | src/ingest/node-runtime.ts | node-runtime.tcs-109 "pre-announcement: 11 reads then release" (next check +60 min each read) |
| "until the post contains a release" | T1, T2 | src/ingest/runtime-text.ts, src/ingest/node-runtime.ts | node-runtime.tcs-109 "11 reads then release" (ledger `ok`, advisories stored) |
| "older than 30 days … mark it `failed_terminal` with a warning" | T2, T4 | src/ingest/node-runtime.ts, migrations/0034 | node-runtime.tcs-109 "older than 30 days is failed_terminal with one warning"; "knob" |
| "node coverage in `/v1/status` … must not read `complete: true`" | T3 | src/check/coverage.ts, src/site/data.ts | coverage-hold.tcs-109 (status cases) |
| "… and in the `coverage` block of `/v1/check`" | T3 | src/check/coverage.ts, src/check/run.ts | coverage-hold.tcs-109 (check cases) |
| "put `december-2026-security-releases`, `november-2026-security-releases` … back to pending" | T4 | migrations/0034 | node-runtime.tcs-109 "repair migration: Dec, Nov … pending and due" |
| "… and the 3 `failed_terminal` ledger rows back to pending" | T4 | migrations/0034 | same test (failed_terminal rows pending; a retrying row unchanged) |
| "Keep the existing ledger and its `ok/empty/pending/failed_*` counts" | T4, T5 | migrations/0034 (UPDATE only), docs | node-runtime.tcs-109 status ledger keys; tests/routes/status-ledger.tcs-50 (run) |
| "a pre-announcement for 11 reads and then becomes a release is ingested … ledger row `ok`" | T1, T2 | as above | node-runtime.tcs-109 "11 reads then release" |
| "while a pre-announcement row is pending, the node coverage row is not `complete`" | T3 | as above | coverage-hold.tcs-109 |
| "A fixture of the real December 2026 post parses to 25 CVE ids with fixed versions for 22.x, 24.x and 26.x" | T1 | fixtures 2026-12-09.tcs-109.html | node-runtime.tcs-109 "december fixture" (A1) |
| "The November post … may have the same gap. Check it." | T1, T4 | fixture 2026-11-11.tcs-109.html, 0034 | node-runtime.tcs-109 "november fixture" |
| "After deploy: CVE-2026-143941 returns 200, and `node-runtime.last_warning` is null" | T1, T2, T4 | 0034 (warning clear) | in-suite: "after the repair, one run reads Dec/Nov; CVE-2026-143941 is 200"; prod probe not runnable here (A4) |
| NEGATIVE: no more "pre-announcement with no release after 10 reads, not read again" | T2 removes the branch | src/ingest/node-runtime.ts | node-runtime.tcs-109 "11 reads": no "not read again" warning |
| Out of scope: KEV, scripts/launch-check.sh | none | none | the diff has no file under src/ingest/kev.ts or scripts/ |

## Acceptance tests

`tests/ingest/node-runtime.tcs-109.test.ts` (vitest + `@cloudflare/vitest-pool-workers`, `createRuntimeFake`, unique URLs per case), 11 cases:
- December fixture: 17 rated `<h3>` CVE headings; fixed {22: 22.24.0, 24: 24.24.0, 26: 26.15.0}; not a pre-announcement; 25 distinct CVE ids on the page; 17 docs.
- November fixture: 16 rated headings; fixed {22: 22.23.5, 24: 24.22.3, 26: 26.13.1}.
- 11 reads then release: `pending` on each read, with no "not read again" warning. Read 12 stores the release, and the row is `ok`.
- Older than 30 days: failed_terminal with one warning, and not read again. A post 30 days minus 1 hour old is still pending.
- Knob 5 days: a 6-day-old pre-announcement is failed_terminal.
- Legacy `empty` newest row: `pending` again on its next read.
- Repair migration: Dec, Nov and the failed_terminal rows are pending and due. The retrying and ok rows are unchanged. The stale warning is cleared.
- Repair migration: the knob is seeded as 30, and an edited 7 is kept.
- Repair migration: after the repair, one run reads Dec and Nov, and GET /v1/events/cve/CVE-2026-143941 returns 200.

`tests/routes/coverage-hold.tcs-109.test.ts`, through the production routes:
- Baseline: `complete: true`.
- A pending row 2 days old: /v1/status node `complete: false` with the stored `since`, and /status shows `partial`. POST /v1/check with node 24.3.0 gives `complete: false`.
- The negatives and positives of invariant (c).
- A check with only an npm dependency gets no hold statement.
- EXPLAIN QUERY PLAN on 500 rows names `idx_node_runtime_posts_state_next`.

Suites at regression risk: the files under `## Verify (run, not edited)` and the three tcs-69/tcs-1 files above.

## QA screens

- GET https://tocsin.sh/v1/status: node-runtime `last_warning`, `ledger` counts, node `coverage.complete`.
- GET https://tocsin.sh/status: the node row of the Coverage table (`complete` / `partial`).
- GET https://tocsin.sh/v1/events/cve/CVE-2026-143941 and /v1/events/cve/CVE-2026-144283: 200 after the first cron run past deploy.
- POST https://tocsin.sh/v1/check with `node 24.3.0`: the December CVEs are in the findings.
No browser flow: these are JSON routes and server-rendered pages.

## ASSUMPTIONS

- A1. "parses to 25 CVE ids": the December page holds 25 distinct CVE ids. Only 17 are rated CVE headings, the new CVEs. The other 8 are older CVEs named in the text ("Incomplete fix for CVE-2026-106072", …). The test asserts 17 emitted advisories and 25 distinct ids on the page. Other reading: emit 25 advisories. I rejected it because the 8 have no rating or fixed version in this post (repo rule 10). The ticket's "19 CVEs" for November is 16 rated headings for the same reason.
- A2. "pending or abandoned": the hold is bounded to posts published within `retry_incomplete_days` (365). Without a bound, the 2 real 2019/2021 pre-announcements would keep node coverage `partial` forever. Other reading: no bound, and node coverage in prod is then always partial.
- A3. No `NODE_PARSER_REV` bump. The `<h3>` split gives the same output on every feed post that parses today. The migration resets Dec and Nov, and a bump would only re-read 50 posts. Other reading: bump to "5". Then every post is re-read over about 3 runs.
- A4. "`last_warning` is null" after deploy: 0034 clears the read-cap warning. The 3 reset failed_terminal rows are old posts, and their re-read can write their old warning again. The two real 2019/2021 pre-announcements and the eleven 2020–2022 posts with unrated `<h3>` headings warn once when next read. So `last_warning` can become non-null for reasons other than this bug. The done check is: `last_warning` does not name december-2026 or november-2026, and CVE-2026-143941 returns 200. Other reading: suppress warnings for posts older than 365 days. I did not, because that hides an honest note the ticket does not ask to hide.
- A5. Backoff: a fixed 60 minutes (the existing `pending_recheck_minutes` row) for the whole 30 days. This meets "at most 24 h". Other reading: a growing backoff up to 24 h. It is not needed.
- A6. `pending_old_recheck_minutes` leaves `NODE_DEFAULTS` because nothing reads it now. The DB key stays and is ignored. Other reading: keep it as dead config.
- A7. The migration resets every `failed` row with NULL `next_check_at`, not exactly "the 3". In prod these are the same 3 rows (`failed_terminal: 3`).
- A8. Round 3 reuses round 2's approved commit 648f576 unchanged. Rounds 1 and 2 stopped on a box locale defect, not on review (comment 7636396281). Other reading: rebuild from scratch. That gives the same design at a higher cost.
- A10. The round 2 review NOTE about a legacy `empty` "after N reads" row that is not the newest post holding coverage for up to 365 days stays as is: it matches the ticket ("pending or abandoned"). Prod has 13 `empty` rows; I cannot read the prod ledger from this box, so after deploy the operator checks that node coverage returns to `complete: true` once Dec and Nov are `ok`.
- A9. KIND bug (board label hotfix). I agree: there are three defects, and each has a red test on base.

## Design collision check (BH-5791)

Checked 10 listed and 0 derived symbols against main 608b877a454d..608b877a454d and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size

FILES: 7
LINES: 124
DIFF_KB: 225

(Product code only for FILES and LINES: runtime-text 7, node-runtime 31, node-runtime-posts 14, check/coverage 22, check/run 13, site/data 11, migration 26. The 648f576 diff against 608b877 is 225,347 bytes. Most of it is the two recorded `<main>` fixture slices.)

KIND: bug
SIZE: M
