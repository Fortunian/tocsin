# TCS-113 plan: stale node last_warning, and a pending pre-announcement no longer makes `tocsin check` exit 3

Ticket: Fortunian/tocsin#113. Needs #109 (CLOSED, merged as b16c52a). Thread: 0 comments. The body is the spec.
Already on main? `git log origin/main --since=2026-12-11T23:16:59Z` is empty. No commit on main touches
`MARK_OK`, `preAnnouncementHold` or `pending_release` after the ticket was filed. Nothing is done yet.
CodeGraph: not available on this box. The file set comes from grep over callers (cited per file below).

## Spec changes from comments
none

## Scope
1. Warnings: `sources.last_warning` holds only the warnings of the latest run. A run with no warning sets it to NULL.
2. Old terminal posts: a node post older than `retry_incomplete_days` (365) that ends terminal writes no warning. The ledger counts it (`failed_terminal`, `empty`).
3. Pending pre-announcement: a `pending` row younger than `pre_announcement_max_days` (30) does not hold node coverage. The node coverage entry of `/v1/check` and `/v1/status` gets `pending_release: { post, url, published }`. The CLI and the GitHub Action print one line about it. The exit code stays 0 or 1. Exit 3 stays for a real gap and a failed check.
4. Abandoned pre-announcement: it holds node coverage until `published + pre_announcement_max_days + abandoned_hold_days` (30 + 30 = 60 days), not 365. It writes one warning when it is abandoned (already true, kept).
5. Docs: README coverage line names `pending_release`. CLI README exit-code row names the notice. `llms.txt` has no exit-code or coverage line, so it does not change.

## Files to touch
- `src/ingest/registry.ts` — MARK_OK / MARK_FAILED write `last_warning = ?` (no COALESCE). Caller: the ingest cron entry (read only, not edited).
- `src/ingest/types.ts` — comment on `RunResult.warnings`: "Absent or empty clears the stored last_warning".
- `src/ingest/node-runtime.ts` — `NODE_DEFAULTS.abandoned_hold_days: 30`; one helper `warnUnlessOld`; use it in `failTerminal`, `waitPending` (abandon branch) and the old no-CVE branch of `readOne`.
- `src/ingest/node-runtime-posts.ts` — replace `POST_SQL.preAnnouncementHold` with `POST_SQL.nodeRelease` (one statement, one row: `pending` json and `held` flag).
- `src/check/coverage.ts` — `Coverage.pending_release?`; `CoverageRows.held` becomes `SourceHold[]`; `nodeHoldStatement` binds the new SQL; `heldFrom` returns `SourceHold[]`; `coverageFor` sets `complete` from `held` and adds `pending_release` to the owning entry. Callers: `src/check/run.ts:79` (`heldFrom(holdRes)`, compiles unchanged) and the status loader (compiles unchanged, see Sibling claims).
- `packages/cli/src/check.ts` — `Coverage.pending_release?`; `mergeCoverage` keeps it; `print` writes one notice line; header comment on exit codes.
- `action/check.mjs` — `finish` writes one notice line when a coverage entry has `pending_release`; exit code unchanged.
- `README.md` — line 76 (coverage item) names `pending_release`; line 28 exit-code sentence adds "a pre-announced release is not a gap".
- `packages/cli/README.md` — exit-code row 3 note.
- `tests/ingest/registry.tcs-113.test.ts` (new)
- `tests/ingest/node-runtime.tcs-113.test.ts` (new)
- `tests/routes/pending-release.tcs-113.test.ts` (new)
- `tests/cli/check-pending-release.tcs-113.test.ts` (new)
- `tests/action/pending-release.tcs-113.test.ts` (new)
- `tests/cron/warnings.tcs-50.test.ts` (premise change, see below)
- `tests/routes/coverage-hold.tcs-109.test.ts` (premise change, see below)
- `tests/ingest/node-runtime-ledger.tcs-69.test.ts` (premise change, see below)

## Tests that must change
- `tests/cron/warnings.tcs-50.test.ts`: case 3 pins "a later run with no warnings keeps last_warning"; this ticket makes that run clear it (expect null).
- `tests/routes/coverage-hold.tcs-109.test.ts`: pins that a pending pre-announcement 2 days old makes node `complete: false` on `/v1/status`, `/status` and `/v1/check` (now `complete: true` plus `pending_release`), that `retry_incomplete_days` bounds the hold window (now `pre_announcement_max_days` + `abandoned_hold_days`), and the EXPLAIN binds of `POST_SQL.preAnnouncementHold` (renamed `POST_SQL.nodeRelease`, new binds). The 40-day abandoned case and the 5-day legacy-empty case stay positive; the 400-day cases stay negative.
- `tests/ingest/node-runtime-ledger.tcs-69.test.ts`: the "no updates" case pins a warning for the 2019 post older than 365 days (`last_warning` toBe "...older than 365 days, not read again"); now no warning and `last_warning` null.

## Verify (run, not edited)
- `tests/ingest/node-runtime.tcs-109.test.ts` (31-day and 6-day abandon warnings must still appear; posts are younger than 365 days)
- `tests/ingest/node-runtime-walk.tcs-69.test.ts`, `tests/ingest/node-runtime.tcs-30.test.ts`, `tests/ingest/node-runtime-posts-2025-2026.tcs-76.test.ts`, `tests/ingest/deno-runtime.tcs-41.test.ts`
- `tests/cli/check-coverage.tcs-32.test.ts`, `tests/cli/check-summary.tcs-28.test.ts`, `tests/action/check.tcs-33.test.ts`
- `tests/check/coverage.tcs-32.test.ts`, `tests/routes/status-ledger.tcs-50.test.ts`, `tests/worker/migrations.tcs-1.test.ts` (no new migration, so it must stay green unchanged)
- `npm run typecheck`, `npm test`

## Tasks

### T1. last_warning holds only the latest run
Edit `src/ingest/registry.ts:31-33`: `last_warning = ?` in MARK_OK and MARK_FAILED. A thrown run (no result) writes NULL too. Fix the comment at line 31 and `src/ingest/types.ts:15-16`.
Test `tests/ingest/registry.tcs-113.test.ts` (stub ingester through `runIngesters`, unique source id per test, pattern of `tests/cron/warnings.tcs-50.test.ts`): (a) run with warning then run with none: `last_warning` null; (b) run with warning A then run with warning B: B only; (c) warning run then a failed run with errors and no warnings: null, `last_error` set; (d) warning run then a thrown run: null.
Edit `tests/cron/warnings.tcs-50.test.ts` case 3: rename to "clears last_warning", expect null.
VALIDATE: npx vitest run tests/ingest/registry.tcs-113.test.ts tests/cron/warnings.tcs-50.test.ts
SATISFIES: "`last_warning` shows only the warnings of the latest run. A run with no warning clears it." / acceptance "a run with a warning followed by a run with none leaves `last_warning` null"

### T2. No warning for a terminal post older than 365 days
In `src/ingest/node-runtime.ts` add `function warnUnlessOld(w: Walk, post: FeedItem, note: string)`: push the note only when `!isOld(w, post)`. Use it in:
- `failTerminal` (line ~382): every terminal-failed path (old 404/410, old incomplete post, bad link).
- `waitPending` abandon branch (line ~368): keep the `wasTerminal` guard; an old abandoned post writes none.
- `readOne` old no-CVE branch (line ~463): an old post with no CVE heading writes none.
The summary line and the ledger row stay. `retryLater` and `storeDocs` do not change (they act only on recent posts or on `ok` rows).
Test `tests/ingest/node-runtime.tcs-113.test.ts` (fake fetch via `createRuntimeFake`, ledger seed via `tests/ingest/node-ledger-seed.tcs-69`): (a) a pre-announcement post published 400 days ago, read once: row `failed`, `next_check_at` null, `r.warnings` undefined; (b) an incomplete post 400 days old: `failed` terminal, no warning; (c) a post 400 days old with no CVE heading: `empty`, no warning; (d) near miss: a pre-announcement 31 days old still gives exactly one warning; (e) near miss: 364 days old incomplete post goes through `retryLater` and warns; (f) through `runIngesters`: first run with only the 400-day posts leaves `last_warning` null; `/v1/status` ledger counts include them (`failed_terminal` >= 2, `empty` >= 1).
Edit `tests/ingest/node-runtime-ledger.tcs-69.test.ts` "no updates" case: `last_warning` null.
VALIDATE: npx vitest run tests/ingest/node-runtime.tcs-113.test.ts tests/ingest/node-runtime-ledger.tcs-69.test.ts tests/ingest/node-runtime.tcs-109.test.ts tests/ingest/node-runtime-walk.tcs-69.test.ts
SATISFIES: "Posts that are terminal and older than 365 days do not write a warning on each run; they are counted in the ledger only." / acceptance "a terminal post older than 365 days writes no warning on a later run"

### T3. One SQL read: pending release and hold
In `src/ingest/node-runtime-posts.ts` replace `preAnnouncementHold` with `nodeRelease`. Binds: 1 = now ISO, 2 = fallback `pre_announcement_max_days`, 3 = fallback `abandoned_hold_days`. Shape:
```sql
WITH cfg AS (SELECT
   COALESCE((SELECT CAST(json_extract(config_json,'$.pre_announcement_max_days') AS INTEGER) FROM sources WHERE id='node-runtime'), ?2) AS max_days,
   COALESCE((SELECT CAST(json_extract(config_json,'$.abandoned_hold_days') AS INTEGER) FROM sources WHERE id='node-runtime'), ?3) AS hold_days),
 b AS (SELECT strftime('%Y-%m-%dT%H:%M:%SZ', ?1, '-' || max_days || ' days') AS young,
              strftime('%Y-%m-%dT%H:%M:%SZ', ?1, '-' || (max_days + hold_days) || ' days') AS oldest FROM cfg)
SELECT
 (SELECT json_object('url', url, 'published', published) FROM node_runtime_posts, b
    WHERE state = 'pending' AND published >= b.young ORDER BY published DESC LIMIT 1) AS pending,
 (SELECT 1 FROM node_runtime_posts, b WHERE state IN ('pending','failed','empty') AND published >= b.oldest
    AND ((state = 'pending' AND published < b.young) OR (state <> 'pending' AND last_error LIKE '%: pre-announcement with no release after %')) LIMIT 1) AS held
```
(The builder may use positional `?` with repeated binds if D1 rejects `?N`; the EXPLAIN test pins the index either way.)
Rules: a `pending` row younger than max_days is a pending release, not a hold. A `pending` row older than max_days (not yet re-read) and an abandoned row (failed note or legacy empty note) hold until `published + max_days + hold_days`.
In `src/ingest/node-runtime.ts` add `abandoned_hold_days: 30` to `NODE_DEFAULTS` with a comment: "Days after pre_announcement_max_days that an abandoned pre-announcement still holds node coverage. Read from sources.config_json of row node-runtime (the hold read in node-runtime-posts.ts); not seeded, this is the documented fallback." `readNodeConfig` validates it as a positive integer (existing `readRuntimeConfig`).
VALIDATE: npx vitest run tests/routes/pending-release.tcs-113.test.ts -t "EXPLAIN"
SATISFIES: "A pre-announcement abandoned at 30 days stops holding coverage after 30 more days, not 365"

### T4. Coverage entry carries `pending_release`; pending is not partial
In `src/check/coverage.ts`:
- `export interface PendingRelease { post: string; url: string; published: string }` (`post` = last path segment of `url`).
- `Coverage.pending_release?: PendingRelease` (key present only when set, so existing `toEqual` pins of other entries hold).
- `export interface SourceHold { source: string; held: boolean; pending_release?: PendingRelease }`; `CoverageRows.held?: SourceHold[]`.
- `nodeHoldStatement(db, now)` binds `POST_SQL.nodeRelease` with `now.toISOString()`, `NODE_DEFAULTS.pre_announcement_max_days`, `NODE_DEFAULTS.abandoned_hold_days`.
- `heldFrom(res)`: parse row 0; `held = r.held === 1`; `pending_release` from `JSON.parse(r.pending)` when non-null; return `[]` when neither.
- `coverageFor`: `complete = r !== undefined && r.coverage_since !== null && !hold?.held`; add `pending_release` when `hold?.pending_release`.
`src/check/run.ts` needs no edit (`heldFrom(holdRes)` keeps its call shape; `partial_coverage` skip still follows `complete`). The status loader calls `coverageFor` and spreads each entry, so `/v1/status` gets the key with no edit there.
Test `tests/routes/pending-release.tcs-113.test.ts` (production routes via `exports.default.fetch`, rows dated from `Date.now()`, unique URLs per case):
(a) pending row 2 days old: `/v1/status` node `{ complete: true, pending_release: { post, url, published } }`; `/v1/check?node=24.3.0` coverage the same and `skipped` has no `partial_coverage`.
(b) pending row 2 days old plus an abandoned row 40 days old: `complete: false` and `pending_release` set.
(c) decision table for `held` (each asserts node `complete` on both routes): positive: abandoned failed 40 d, abandoned failed 59 d, legacy empty "after 10 reads" 5 d, pending 31 d (past max, not re-read); negative: abandoned failed 61 d, abandoned failed 400 d, pending 400 d, pending 2 d (pending_release only), recent failed "post incomplete" 2 d, empty "no CVE headings" 5 d, ok 2 d.
(d) knob: `abandoned_hold_days: 5` in config_json makes a 40-day abandoned row not hold; `pre_announcement_max_days: 1` makes a 2-day pending row hold and drops `pending_release`. Restore config in `finally`.
(e) a check with only an npm dependency sends no hold statement; a node dependency sends exactly one more (batch size proxy, as in the TCS-109 test).
(f) EXPLAIN QUERY PLAN on 500 seeded ledger rows: plan contains `idx_node_runtime_posts_state_next`, no `SCAN node_runtime_posts` without `USING`.
Edit `tests/routes/coverage-hold.tcs-109.test.ts`: the two "pending 2 days makes partial" cases now assert `complete: true` (HTML `/status` row shows the complete cell, not `partial`); the `retry_incomplete_days` window case becomes the `abandoned_hold_days` window; EXPLAIN uses `POST_SQL.nodeRelease` with 3 binds; the batch-size case asserts `complete: true` for the pending row.
VALIDATE: npx vitest run tests/routes/pending-release.tcs-113.test.ts tests/routes/coverage-hold.tcs-109.test.ts tests/check/coverage.tcs-32.test.ts
SATISFIES: "a pending pre-announcement inside its 30-day window is reported in the `coverage` block of `/v1/check` and in `/v1/status` as its own state (for example `pending_release` with the post slug and publish date), not as partial coverage" / acceptance "a pending pre-announcement gives `pending_release` and node coverage `complete: true`; one abandoned at 30 days releases coverage 30 days later"

### T5. CLI prints the notice and keeps 0 or 1
`packages/cli/src/check.ts`: `Coverage.pending_release?: { post: string; published: string; url?: string }`; `mergeCoverage` copies `pending_release` from the first part that has it; `print` writes, after the Coverage line, one line per entry with it:
`Note: <ecosystem> security release pre-announced (<post>, <published YYYY-MM-DD>). Tocsin reads it on release day; this is not a coverage gap.`
`--json` passes the field through unchanged. `--summary` does not change (one line, already carries the real exit code). Update the header comment (lines 1-4). Exit logic at line 187 does not change: the server sends `complete: true`.
Test `tests/cli/check-pending-release.tcs-113.test.ts` (helpers `fakeIo` from `tests/cli/helpers.tcs-13.js`, fake fetch only, 0 network): (a) runtimes answer with node `{ complete: true, pending_release }`, no affected: exit 0, stdout has the Note line exactly once; (b) the same with one affected item: exit 1, Note line present; (c) node `{ complete: false, pending_release }` (a real hold too), no affected: exit 3; (d) no `pending_release`: no Note line; (e) `--json`: the field is in the printed document.
VALIDATE: npx vitest run tests/cli/check-pending-release.tcs-113.test.ts tests/cli/check-coverage.tcs-32.test.ts tests/cli/check-summary.tcs-28.test.ts
SATISFIES: "The CLI and the GitHub Action print one line about it and keep the exit code the check would have without it (0 or 1). Exit 3 stays for a real coverage gap and for a failed check." / acceptance "`packages/cli` test: a check response with `pending_release` and no affected item exits 0 and prints the notice; with an affected item it exits 1"

### T6. GitHub Action prints the notice
`action/check.mjs` `finish`: for each `data.coverage` entry with `pending_release`, `io.out` the same Note line (one per entry). JSDoc type of CheckResult gets the optional field. Exit code untouched.
Test `tests/action/pending-release.tcs-113.test.ts` (helpers `tests/action/helpers.tcs-33.ts`, fake fetch): answer with `pending_release` and no affected: exit 0, one Note line; with an affected item and `fail-on: affected`: exit 1, Note line present; without the field: no Note line.
VALIDATE: npx vitest run tests/action/pending-release.tcs-113.test.ts tests/action/check.tcs-33.test.ts
SATISFIES: "The CLI and the GitHub Action print one line about it"

### T7. Docs
`README.md:28`: keep the exit codes; add "A Node release that is pre-announced and not out yet is not a gap: the check prints a note and keeps 0 or 1." `README.md:76`: the coverage item may carry `pending_release: { post, url, published }`. `packages/cli/README.md:89`: same note on row 3. `llms.txt` (in `src/routes/discovery.ts`) has no exit-code or coverage line: no change.
VALIDATE: grep -n "pending_release" README.md packages/cli/README.md && npx vitest run tests/docs
SATISFIES: "Update the README and `llms.txt` lines that describe exit codes and coverage if they change."

## Changed symbols
- format `sources.last_warning`: holds only the latest run's warnings; NULL after a run with none (was: kept by COALESCE).
- function `runIngesters` (src/ingest/registry.ts): status write clears `last_warning`. callers: left alone: the ingest cron entry calls it unchanged.
- function `failTerminal`, `waitPending`, `readOne` (src/ingest/node-runtime.ts): no warning for a post older than `retry_incomplete_days`.
- format `NODE_DEFAULTS` (node-runtime config_json): new key `abandoned_hold_days` (fallback 30).
- format `POST_SQL.preAnnouncementHold` -> `POST_SQL.nodeRelease`: returns columns `pending` (json or NULL) and `held` (1 or NULL); 3 binds.
- function `nodeHoldStatement`, `heldFrom`, `coverageFor` (src/check/coverage.ts): `held` becomes `SourceHold[]`; `pending_release` on the entry. callers: left alone: `src/check/run.ts` and the status loader keep their call shape and compile unchanged.
- format `Coverage` JSON of `GET /v1/check`, `POST /v1/check` and `GET /v1/status`: optional `pending_release: { post, url, published }`; `complete` is true while only a pending release exists.
- verb `tocsin check`: prints a Note line for `pending_release`; exit codes unchanged in meaning.
- function `finish` (action/check.mjs): prints the Note line.

## Edge cases
- Pending and abandoned rows at once: `complete: false` and `pending_release` set; exit 3 (real gap).
- A pending row past 30 days that the ingester has not re-read yet: counts as abandoned for the hold (held until day 60), no `pending_release`.
- Legacy `empty` rows with "after 10 reads": hold inside the 60-day window, as before inside 365.
- An old node server answer (no field): CLI and Action print nothing new.
- `coverage_since` NULL: node stays partial whatever the pending row says (complete needs coverage_since).
- Config knob 0 or negative: `readRuntimeConfig` rejects it on the ingest side; the SQL side reads the raw value (same behaviour as today's `retry_incomplete_days` read).
- A thrown ingest run: `last_warning` NULL (no warnings known for that run); `last_error` carries the failure.

## Iron laws that bite
- Additive-only schema: no migration, no schema change. `abandoned_hold_days` is a config_json key with a code fallback (see ASSUMPTIONS).
- Knobs (BH-7945): `abandoned_hold_days` is read from `sources.config_json` (SQL COALESCE + `readRuntimeConfig`); the literal 30 is its documented fallback. `pre_announcement_max_days` is reused, not copied.
- Indexes / EXPLAIN: no new table. The new statement uses `idx_node_runtime_posts_state_next` (state IN / state =); EXPLAIN test at 500 rows (T4 f). No correlated per-row subquery over a large table: the config subselects are on `sources` by primary key, once per statement.
- Retention: no new growing table; `node_runtime_posts` retention unchanged (docs/RETENTION.md).
- Feed reads cheap: statement count per check and per status read stays the same (one hold statement, same batch).
- Deterministic, no LLM, no metered call: dedup-before-spend does not apply.
- Sortable headers, list-over-cards, drill-down, mobile: no UI screen changes. RLS: D1, not Supabase.
- De-AI voice: the Note line is plain and factual (iron rule 10: a fact with a link: the `url` is in the JSON).
- Build discipline: test per ticket file (A, BH-5792 assert owned fields only); no weakened tests (premise edits only, each listed); one heavy check at a time.

## Performance
- Reads: `/v1/check` with a node dependency: one batch, the same count as today (cursor, candidates, backfill, sources, 1 hold). `/v1/status`: one batch, same count. No new await.
- Parallel: unchanged (batch).
- Statement count: unchanged (+0).
- Index: `idx_node_runtime_posts_state_next` for both subselects.
- 12-month rows: `node_runtime_posts` ~60 today, under 200 in 12 months; `sources` 10 rows.
- Skeleton / loading: no screen.

## Entry points
no user-facing entry point (API JSON field, CLI and Action output lines; no app screen or nav)

## Tables looked at
- none: this plan adds no table

## ASSUMPTIONS
- "30 more days" knob: assumed a new config_json key `abandoned_hold_days` (fallback 30), read by the hold SQL and `readNodeConfig`, not seeded by a migration. Reason: a migration adds a line to the pinned migration list test and collides with a sibling build that also adds a migration. Other reading: seed it with `migrations/0035_*.sql` (json_set if NULL) plus the migration-list test edit.
- "Terminal and older than 365 days do not write a warning": assumed it covers the three terminal-not-ok paths (failTerminal, abandoned pre-announcement, old no-CVE empty), with "older" = `retry_incomplete_days`. `storeDocs` warnings on an old `ok` post (a CVE not emitted) stay. Other reading: suppress those too.
- A thrown run (no result) clears `last_warning` (the latest run had no known warning). Other reading: keep it on a thrown run.
- `pending_release` is an optional key on the node coverage entry, not a new `state` field on every entry. Other reading: a `state` enum on every entry (changes every coverage consumer).
- A pending row older than `pre_announcement_max_days` that is not yet re-read holds coverage like an abandoned one. Other reading: no hold until the ingester marks it.
- The GitHub Action sends only lockfiles, so node coverage never appears in its answer today. The Note line is still added, generic over any entry with the field, so the Action is ready when runtimes are sent.
- `tocsin check --summary` stays one line with no notice. Other reading: append the notice to the summary line.
- The HTML `/status` page is not changed by this ticket; with only a pending row it now shows node as complete. A visible notice there is out of scope (sibling build owns that renderer).
- After-deploy check (`node-runtime.last_warning` null on https://tocsin.sh/v1/status after one clean run) is a post-merge probe; the build states it as owed.

## Sibling claims (not touched)
- TCS-111 is editing `src/site/data.ts`, `site/status.ts`, `docs/API.md`, `src/cron/run.ts`, `migrations/0034_backfill_live_counts.sql`, `tests/routes/status-coverage.tcs-32.test.ts` and others. This plan edits none of them. The status loader in `src/site/data.ts` calls `heldFrom` and `coverageFor` with an unchanged call shape, so `/v1/status` gets `pending_release` with no edit there. `docs/API.md` (and its generated page) is not updated here; the README carries the field. If TCS-111 merges first and changes the `heldFrom` call, the rebase must keep `held: heldFrom(holdRes)`.

```pr-body-requires
TEST-CHANGE: tests/cron/warnings.tcs-50.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/coverage-hold.tcs-109.test.ts <- Tests that must change
TEST-CHANGE: tests/ingest/node-runtime-ledger.tcs-69.test.ts <- Tests that must change
## ASSUMPTIONS <- plan ASSUMPTIONS section
```

## Reproduction
REPRO: npx vitest run tests/ingest/registry.tcs-113.test.ts tests/routes/pending-release.tcs-113.test.ts tests/cli/check-pending-release.tcs-113.test.ts
OBSERVED: a run with no warning keeps the old `last_warning` (COALESCE); a 2-day-old pending pre-announcement makes node `complete: false`, so `/v1/check?node=24.3.0` skips node as `partial_coverage` and `tocsin check` exits 3; an abandoned pre-announcement holds node partial until 365 days after publish.
EXPECTED: `last_warning` null after a clean run; node `complete: true` with `pending_release`; CLI exit 0 (or 1 with an affected item) and one Note line; an abandoned row stops holding at day 60.
ROOT CAUSE: src/ingest/registry.ts:32 (`last_warning = COALESCE(?, last_warning)`, also :33); src/ingest/node-runtime-posts.ts:43-46 (`preAnnouncementHold` treats `pending` as a hold and windows on `retry_incomplete_days`); src/check/coverage.ts:83 (`!held.has(...)` sets complete false); src/ingest/node-runtime.ts:368,382,463 (warnings pushed for posts older than 365 days).
BLAST RADIUS: `runIngesters` writes every source's status (osv, nvd, kev, epss, node, php, python, deno, bun): each now clears its warning on a clean run. `coverageFor` / `heldFrom` feed `runCheck` (`GET/POST /v1/check`, the watch-list dependency match → `runCheck` coverage), the status loader (`/v1/status`, `/status`). CLI `checkResult` and the Action `finish` read the coverage block.

## System invariants
(a) Cross-run state: `sources.last_warning` (one row per source, primary key id) and `node_runtime_posts` (primary key url). No new store. The hold is computed per read from the ledger; nothing is cached.
(b) Side effects: no external side effect is added. The only write is the source status UPDATE in `runIngesters`, after the run; a failed status write is logged and never stops the next source (unchanged). Printing the Note line never changes an exit code.
(c) Negative list for the hold/pending classifier (gates the client-visible exit code): must NOT be a pending release: an `ok` row, a `failed` "post incomplete" row, an `empty` "no CVE headings" row, a pending row older than 30 days, a pending row older than 400 days. Must NOT hold: an abandoned row at day 61 and day 400, a pending row 2 days old alone, an empty row without the marker. All are rows in T4 (c).
(d) Neighbours: the ingest cron entry (not edited) runs `runIngesters`; the mail source writes `last_warning` directly through `MAIL_WARNING_SQL` (not through `runIngesters`, unchanged). The watch-list dependency match reads `runCheck` coverage: a pending release no longer marks node deps `partial_coverage` there either, which is the ticket's intent. The status-page badge reads `loadStatus` without coverage: unaffected. Migration 0034 seeded `pre_announcement_max_days`; this plan reads it, never writes it.

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "`last_warning` shows only the warnings of the latest run. A run with no warning clears it." | T1 | src/ingest/registry.ts | tests/ingest/registry.tcs-113.test.ts (a)(b)(c)(d) |
| "Posts that are terminal and older than 365 days do not write a warning on each run; they are counted in the ledger only." | T2 | src/ingest/node-runtime.ts | tests/ingest/node-runtime.tcs-113.test.ts (a)(b)(c)(f) |
| negative: stop the warning of old terminal posts, keep it for recent ones | T2 | src/ingest/node-runtime.ts | tests/ingest/node-runtime.tcs-113.test.ts (d)(e) |
| "reported in the `coverage` block of `/v1/check` and in `/v1/status` as its own state (… `pending_release` with the post slug and publish date), not as partial coverage" | T3, T4 | src/ingest/node-runtime-posts.ts, src/check/coverage.ts | tests/routes/pending-release.tcs-113.test.ts (a)(c) |
| "The CLI … print one line about it and keep the exit code … (0 or 1)" | T5 | packages/cli/src/check.ts | tests/cli/check-pending-release.tcs-113.test.ts (a)(b) |
| "the GitHub Action print one line about it" | T6 | action/check.mjs | tests/action/pending-release.tcs-113.test.ts |
| "Exit 3 stays for a real coverage gap and for a failed check." | T4, T5 | src/check/coverage.ts, packages/cli/src/check.ts | tests/cli/check-pending-release.tcs-113.test.ts (c); tests/routes/pending-release.tcs-113.test.ts (b); tests/cli/check-coverage.tcs-32.test.ts (unchanged) |
| "A pre-announcement abandoned at 30 days stops holding coverage after 30 more days, not 365" | T3, T4 | src/ingest/node-runtime-posts.ts, src/ingest/node-runtime.ts | tests/routes/pending-release.tcs-113.test.ts (c) 59 d held / 61 d not, (d) knob |
| "and writes one warning when it is abandoned" | T2 (kept) | src/ingest/node-runtime.ts | tests/ingest/node-runtime.tcs-113.test.ts (d); tests/ingest/node-runtime.tcs-109.test.ts |
| "Update the README and `llms.txt` lines that describe exit codes and coverage if they change." | T7 | README.md, packages/cli/README.md | grep VALIDATE in T7; llms.txt has no such line |
| "After deploy: `node-runtime.last_warning` on https://tocsin.sh/v1/status is null after one clean run." | T1 (post-deploy probe) | — | owed after deploy: `curl -s https://tocsin.sh/v1/status \| jq '.sources[] \| select(.id=="node-runtime") \| .last_warning'` |
| "Out of scope: the KEV source (#110) and the launch-check script (#111)" | none | — | no file of either is in files to touch |

## Acceptance tests
- `tests/ingest/registry.tcs-113.test.ts`: warning run then clean run → `last_warning` null; A then B → B; warning then failed-with-errors → null; warning then thrown → null.
- `tests/ingest/node-runtime.tcs-113.test.ts`: 400-day pre-announcement, incomplete and no-CVE posts are terminal with `warnings` undefined; 31-day pre-announcement gives exactly one warning; 364-day incomplete post still warns; via `runIngesters` `last_warning` null and ledger counts include the old rows.
- `tests/routes/pending-release.tcs-113.test.ts`: `pending_release` with `post`, `url`, `published` and `complete: true` on `/v1/status` and `/v1/check`; no `partial_coverage` skip; the held decision table (59 d held, 61 d not, pending 31 d held, 400 d not, …); knob rows; one extra statement only for node checks; EXPLAIN uses `idx_node_runtime_posts_state_next`.
- `tests/cli/check-pending-release.tcs-113.test.ts`: exit 0 + Note line; exit 1 + Note line with an affected item; exit 3 when also `complete: false`; no Note without the field; `--json` carries the field.
- `tests/action/pending-release.tcs-113.test.ts`: Note line, exit 0 / 1 unchanged.
- Regression suites at risk: `tests/ingest/node-runtime*.test.ts`, `tests/cron/warnings.tcs-50.test.ts`, `tests/routes/coverage-hold.tcs-109.test.ts`, `tests/check/coverage.tcs-32.test.ts`, `tests/cli/check-*.test.ts`, `tests/action/check.tcs-33.test.ts`, `tests/routes/status-ledger.tcs-50.test.ts`, `tests/ingest/deno-runtime.tcs-41.test.ts`.

## QA screens
- `GET https://tocsin.sh/v1/status`: node coverage entry; `sources[node-runtime].last_warning` null after one clean run.
- `GET https://tocsin.sh/v1/check?node=24.3.0`: coverage block shows `pending_release` while the December 2026 pre-announcement is pending, `complete: true`.
- `npx tocsin check` in a project with node installed: exit 0 and the Note line during a pre-announcement week.
- `https://tocsin.sh/status` (HTML): node row renders (no change expected beyond complete/partial cell).

## Design collision check (BH-5791)

Checked 9 listed and 0 derived symbols against main b16c52abb034..b16c52abb034 and no open PRs (unread (GitHub did not answer (rc 75, lane-budget))).
The open PRs could not be read, so this check is not complete.
- `none`: no checked symbol changed after the base.

## Size
FILES: 7
LINES: 170
DIFF_KB: 45

KIND: bug
SIZE: M
