# TCS-109 plan: Node pre-announcement abandoned after 10 reads; December 9 release missing

Ticket: Fortunian/tocsin#109 (labels ai-build, hotfix). Thread: 0 comments. The body is the spec.
Base: origin/main 608b877. Already on main? `git log origin/main --since=2026-12-11T20:46:47Z` gives no commit. Nothing of this ticket is on main.
CodeGraph: not available on this box (prompt header line). Callers below come from grep.

## Finding (read this first)

The ticket names the read cap as the cause. The read cap is real, but it is not the whole cause. I ran the repo parser (`parseNodeSecurityPost`, src/ingest/node-runtime.ts:169) on the live pages, recorded 2026-12-11T20:56Z:

| Post | Today | With `<h3>` sections |
|---|---|---|
| december-2026-security-releases | 0 CVE headings, `isNodePreAnnouncement` = true | 17 rated CVE headings, fixed 22.24.0 / 24.24.0 / 26.15.0, not a pre-announcement |
| november-2026-security-releases | 0 CVE headings, pre-announcement = true | 16 rated CVE headings, fixed 22.23.5 / 24.22.3 / 26.13.1 |

The November and December posts put each CVE heading in an `<h3>` under an `<h2>`. `htmlSections` (src/ingest/runtime-text.ts:35) splits only on `<h1>`/`<h2>`. The release text still holds "will release new versions", so `PRE_ANNOUNCE` matches. The parser therefore calls the finished release a pre-announcement on every read. The December row is the newest feed post, so `selectDue` reads it on every run already (node-runtime.ts:337), and it still stays "empty". Without the parser fix, the ledger change alone would read the post for 30 days and then mark it failed_terminal. The fix needs both parts.

Prod ledger cross-check (`GET https://tocsin.sh/v1/status`, 2026-12-11T20:5xZ): node-runtime `ledger: {ok: 23, empty: 13, pending: 11, failed_retrying: 0, failed_terminal: 3}`, `coverage_since: 2024-07-08T03:00:00Z`, node coverage `complete: true`. Today's parser classifies 13 of the 50 feed release posts as pre-announcements: December, November and 11 posts from 2019-12 to 2022-01. That matches the 11 pending rows plus the 2 abandoned rows exactly.

With the `<h3>` change, all 12 feed posts that parse to CVE headings today give the same output byte for byte (CVE ids, ratings, lines and fixed versions). All 9 recorded fixtures also give the same output. Of the 11 old pending posts, 9 then show unrated `<h3>` CVE headings (2020–2022 wording: "unparsed", no advisory, a warning). 2 stay real pre-announcements (2019-12-18, 2021-08-31). The live dist index holds all 6 fixed versions above.

The ticket says the December post lists "25 CVEs". The page holds 25 distinct CVE ids: 17 new CVE headings plus 8 older ids named in the text (CVE-2026-106072, -123865, -123867, -123868, -123871, -123872, -48934, -58040; "Incomplete fix for CVE-…", "after CVE-…"). See ASSUMPTIONS A1.

## Reproduction

REPRO: npx vitest run tests/ingest/node-runtime.tcs-109.test.ts
OBSERVED: the recorded December 2026 post parses to 0 CVE headings and `isNodePreAnnouncement` returns true; a pre-announcement read 10 times becomes ledger state `empty` and is never read again; a pending pre-announcement row leaves node coverage `complete: true` on /v1/status and /v1/check.
EXPECTED: the December post gives 17 rated CVE headings (CVE-2026-143941 high on 22.x, 24.x, 26.x) and 17 advisories; a pre-announcement stays `pending` past 10 reads and is ingested when the release text appears; past 30 days it is failed_terminal with one warning; while a recent pre-announcement row is pending or abandoned, node coverage is `complete: false`.
ROOT CAUSE: src/ingest/runtime-text.ts:35 (the section regex `<h([12])` ignores `<h3>` CVE headings, so the release reads as a pre-announcement). Second defect: src/ingest/node-runtime.ts:365 (`n >= w.cfg.max_attempts` makes a pending pre-announcement terminal `empty` after 10 reads). Third defect: src/check/coverage.ts:65 (a runtime is `complete` when `coverage_since` is set, and `coverage_since` is write-once, src/ingest/coverage.ts:12, so a later pending post never lowers it).
BLAST RADIUS: `htmlSections` has one caller, `parseNodeSecurityPost` (node-runtime.ts:173), which feeds `normalizeNodePost`, `isNodePreAnnouncement` and `readOne` (the node-runtime cron). `waitPending` is called only by `readOne` (node-runtime.ts:457). `coverageFor` is called by `runCheck` (src/check/run.ts:74, POST /v1/check `coverage` block and `partial_coverage` skips) and `loadStatus` (src/site/data.ts:175-176, GET /v1/status and the /status HTML page). `loadStatus` without `coverage: true` (home, badge) is not changed.

The REPRO file is new. The executor writes it first, runs it against the merge base for red.txt, then makes the change.

## Scope

1. Parser: read CVE headings in `<h3>` sections (`htmlSections` splits on h1, h2 and h3).
2. Ledger: a pre-announcement is never terminal by a read count. It stays `pending` and is read again after `pending_recheck_minutes` (60, under the 24 h ceiling of the ticket) until it holds a release, or until it is older than `pre_announcement_max_days` (new knob, 30). Past that age it is failed_terminal (`state = 'failed'`, `next_check_at` NULL) with one warning.
3. Coverage: node coverage on /v1/status and in the /v1/check `coverage` block is `complete: false` while a recent pre-announcement row is pending or abandoned.
4. One-time repair migration: December, November and every failed_terminal row go back to `pending`, due now. The stale pre-announcement `last_warning` is cleared.
5. The ledger table, its states and the `ok/empty/pending/failed_*` counts do not change.

Out of scope (ticket): KEV, `scripts/launch-check.sh`.

## Tasks

### T1. Parser reads `<h3>` sections
Edit `src/ingest/runtime-text.ts`: the `htmlSections` regex becomes `/<h([123])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi`. Update its comment ("Splits a page on its <h1>, <h2> and <h3> headings"; name TCS-109 and the Nov/Dec 2026 posts). No other change in the parser: `CVE_HEADING`, `DOWNLOADS`, `PRE_ANNOUNCE` stay. Do NOT bump `NODE_PARSER_REV` (see A3).
Add fixtures (recorded, never hand-edited; README rule of `tests/fixtures/node-runtime/README.md`, the `<main …>…</main>` byte slice):
- `tests/fixtures/node-runtime/2026-12-09.tcs-109.html` from https://nodejs.org/en/blog/vulnerability/december-2026-security-releases (planning recording: /tmp/tcs109/dec.html, sha256 4f7e8edcce45b9e0e2686144dc0148b5219dcddd718f49f363ca3a3ca3d75f8f, 343,285 bytes, 2026-12-11T20:56Z).
- `tests/fixtures/node-runtime/2026-11-11.tcs-109.html` from https://nodejs.org/en/blog/vulnerability/november-2026-security-releases (/tmp/tcs109/nov.html, sha256 d5ccda64e995430ea24dc52fa7f4e698170aa52cab7aaa3cf7a25b9aaaa6d1a1).
- `tests/fixtures/node-runtime/index-since-2026-11.tcs-109.json` from https://nodejs.org/dist/index.json (/tmp/tcs109/dist.json, sha256 14a06218ecd5f75a27d942c72f45d890b6db4dc8fc28308bbb1b015ee5bbd178), the `index.json` line rule with the cut at `2026-11-01`.
- `tests/fixtures/node-runtime/README.tcs-109.md`: table of file, URL, recorded-at, full-file sha256, rule; sha256 of each sliced file.
If /tmp/tcs109 is gone and the box has no egress, cut from a fresh recording in the planning style; never write a byte by hand (D26).
VALIDATE: npx vitest run tests/ingest/node-runtime.tcs-109.test.ts -t "december fixture"
SATISFIES: "A fixture of the real December 2026 post parses to 25 CVE ids with fixed versions for 22.x, 24.x and 26.x."

### T2. Pre-announcement is never abandoned by a read count
Edit `src/ingest/node-runtime.ts`:
- `NODE_DEFAULTS`: add `pre_announcement_max_days: 30` with a comment naming the seed row (`sources.config_json` of `node-runtime`, migrations/0034). Remove `pending_old_recheck_minutes` (its only reader is the branch this task deletes; the key in the DB row is then ignored by `readRuntimeConfig`). Update the `pending_recheck_minutes` and `max_attempts` comments: `max_attempts` no longer applies to a pre-announcement.
- `waitPending` (line 362): remove the `max_attempts` / `prev.state === "empty"` branch and the old-post recheck. New logic:
  - `n = (prev.state === "pending" ? prev.attempts : 0) + 1` (attempts still counts reads).
  - If the post's age (`now - published`) is more than `pre_announcement_max_days` days: write `state: "failed"`, no `next_check_at` (NULL = failed_terminal), `attempts: n`, `last_error: "<link>: pre-announcement with no release after <max> days"`. Push the warning `"<label>: pre-announcement with no release after <max> days, not read again"` only when the previous row was not already failed_terminal. Summary `"<label>: pre-announcement, older than <max> days, not read again"`.
  - Else: write `state: "pending"`, `attempts: n`, `next_check_at = now + pending_recheck_minutes`. No warning (unchanged).
- Update the comments at lines 38-48, 319-323 and 359-361 to the new rule.
- A legacy `empty` row of a pre-announcement younger than 30 days that is read again (the newest post) becomes `pending` again. That is the intended repair path.
VALIDATE: npx vitest run tests/ingest/node-runtime.tcs-109.test.ts -t "pre-announcement"
SATISFIES: "A pre-announcement post is never abandoned by a read count. Keep reading it on each run (a backoff is fine, at most 24 h between reads) until the post contains a release, or until it is older than 30 days. Past 30 days, mark it `failed_terminal` with a warning."

### T3. Node coverage is not complete while a pre-announcement is pending or abandoned
- `src/ingest/node-runtime-posts.ts`: add `POST_SQL.preAnnouncementHold`:
  `SELECT 1 AS held FROM node_runtime_posts WHERE state IN ('pending', 'failed', 'empty') AND published >= strftime('%Y-%m-%dT%H:%M:%SZ', ?, '-' || COALESCE((SELECT CAST(json_extract(config_json, '$.retry_incomplete_days') AS INTEGER) FROM sources WHERE id = 'node-runtime'), ?) || ' days') AND (state = 'pending' OR last_error LIKE '%: pre-announcement with no release after %') LIMIT 1`
  Bind 1 = now ISO, bind 2 = the code fallback `NODE_DEFAULTS.retry_incomplete_days` (365). Uses `idx_node_runtime_posts_state_next` (state IN). The window is the existing `retry_incomplete_days` knob, the same "recent" window that `hasUnreadRecent` uses (A2). Comment the marker: both the T2 note ("… after 30 days") and the legacy note ("… after 10 reads") contain it.
- `src/check/coverage.ts`: add `held?: string[]` to `CoverageRows` (source ids whose coverage is held). In `coverageFor`, a `sources` owner is `complete` only when `coverage_since !== null` and the key is not in `held`. `since` stays the stored value. Add `export function nodeHoldStatement(db, now): D1PreparedStatement` that binds the SQL above (imports `NODE_DEFAULTS` from ../ingest/node-runtime and `POST_SQL` from ../ingest/node-runtime-posts), and `export function heldFrom(res): string[]` → `["node-runtime"]` when the read returned a row.
- `src/check/run.ts` (`runCheck`): when a checked dependency has ecosystem `node`, push `nodeHoldStatement(db, new Date())` into the SAME batch after the two coverage reads; pass `held` to `coverageFor`. No node dependency: no extra statement. Still 1 round trip.
- `src/site/data.ts` (`loadStatus`, only with `coverage: true`): add `nodeHoldStatement` to the same batch after the coverage statements; pass `held` in `rows`. Still 1 round trip; home and badge are unchanged.
VALIDATE: npx vitest run tests/routes/coverage-hold.tcs-109.test.ts
SATISFIES: "While any pre-announcement is pending or abandoned, node coverage in `/v1/status` and in the `coverage` block of `/v1/check` must not read `complete: true`."

### T4. One-time repair migration and knob seed
Create `migrations/0034_node_preannounce_repair.sql` (header: TCS-109, why, additive only: UPDATEs, no schema change; retention unchanged, docs/RETENTION.md):
1. Seed the knob: `UPDATE sources SET config_json = json_set(config_json, '$.pre_announcement_max_days', 30) WHERE id = 'node-runtime' AND json_extract(config_json, '$.pre_announcement_max_days') IS NULL;`
2. Reset: `UPDATE node_runtime_posts SET state = 'pending', attempts = 0, last_error = NULL, next_check_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE url IN ('https://nodejs.org/en/blog/vulnerability/december-2026-security-releases', 'https://nodejs.org/en/blog/vulnerability/november-2026-security-releases') OR (state = 'failed' AND next_check_at IS NULL);` (`%f` gives `SS.SSS`, the same format as `toISOString`, so the due read `next_check_at <= ?` selects them on the next run.)
3. Clear the stale warning: `UPDATE sources SET last_warning = NULL WHERE id = 'node-runtime' AND last_warning LIKE '%pre-announcement with no release after%';`
Each statement is idempotent on a second apply (2 only touches rows that are still terminal or the two URLs, which a later run moves on).
VALIDATE: npx vitest run tests/ingest/node-runtime.tcs-109.test.ts -t "repair migration" && npx vitest run tests/worker/migrations.tcs-1.test.ts
SATISFIES: "One-time repair (migration or ledger reset): put `december-2026-security-releases`, `november-2026-security-releases` and the 3 `failed_terminal` ledger rows back to pending so the next cron run reads them again."

### T5. Retention doc paragraph
Edit the `## node_runtime_posts` paragraph of `docs/RETENTION.md` (one paragraph, in place, not appended): a pending pre-announcement has no attempt cap; it is failed with no next check after `pre_announcement_max_days`; `max_attempts` applies to failed rows only. Rows kept forever; no delete job (unchanged).
VALIDATE: grep -n "pre_announcement_max_days" docs/RETENTION.md
SATISFIES: "Keep the existing ledger and its `ok/empty/pending/failed_*` counts." (the doc must state the ledger rule that ships; D5)

### T6. Existing tests whose premise this ticket changes
Edit only the cases listed under `## Tests that must change`. No other assertion is softened.
VALIDATE: npx vitest run tests/ingest/node-runtime-ledger.tcs-69.test.ts tests/ingest/node-runtime-walk.tcs-69.test.ts tests/worker/migrations.tcs-1.test.ts
SATISFIES: "A pre-announcement post is never abandoned by a read count." (the old tests pin the read cap and the weekly recheck of old pre-announcements that this ticket removes)

## Files to touch

- src/ingest/runtime-text.ts
- src/ingest/node-runtime.ts
- src/ingest/node-runtime-posts.ts
- src/check/coverage.ts
- src/check/run.ts
- src/site/data.ts
- migrations/0034_node_preannounce_repair.sql (new)
- docs/RETENTION.md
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

- npm test
- npm run typecheck
- npm run migrate:local
- tests/routes/status-coverage.tcs-32.test.ts, tests/check/coverage.tcs-32.test.ts, tests/routes/backfill-plan.tcs-32.test.ts, tests/routes/site-plan.tcs-10.test.ts (coverage and status regression)
- tests/ingest/node-runtime.tcs-30.test.ts, tests/ingest/node-runtime-repro.tcs-30.test.ts, tests/ingest/node-runtime-posts-2025-2026.tcs-76.test.ts, tests/ingest/node-runtime-posts-repro.tcs-76.test.ts, tests/ingest/node-runtime.tcs-6.test.ts, tests/ingest/node-history.tcs-32.test.ts (parser regression)

## Tests that must change

- `tests/ingest/node-runtime-ledger.tcs-69.test.ts`: the case "pending cap: a pre-announcement that is not the newest post is empty after max_attempts reads, then never read" pins the read cap that this ticket removes. It becomes: still `pending` after 3 reads with `max_attempts: 3`, no warning, read again at +60 min.
- `tests/ingest/node-runtime-ledger.tcs-69.test.ts`: the case "pre-announcement old: a pre-announcement older than 365 days is read again after pending_old_recheck_minutes (10080)" pins the weekly recheck of an old pre-announcement. It becomes: a pre-announcement older than 30 days is failed_terminal with one warning on its first read and is not read at +10080 min.
- `tests/ingest/node-runtime-walk.tcs-69.test.ts`: `expect(await nodePostRow(PRE_2019)).toMatchObject({ state: "pending" })` pins a pending 2019 pre-announcement. It becomes `{ state: "failed", next_check_at: null }`. If the walk's `last_warning` assertion depends on warning order or the 1,000-char cut, adjust only to keep `toContain("december-2025-security-releases")` true.
- `tests/worker/migrations.tcs-1.test.ts`: `SEEDED_CONFIG["node-runtime"]` pins the seeded config JSON. It gains `"pre_announcement_max_days":30` from migration 0034.

## Changed symbols

- function `htmlSections`: splits on `<h1>`, `<h2>` and `<h3>` (was h1 and h2). callers: `parseNodeSecurityPost` only.
- function `waitPending`: no read cap; age past `pre_announcement_max_days` → failed_terminal with one warning; else pending after `pending_recheck_minutes`.
- format `NODE_DEFAULTS` (node-runtime `sources.config_json` keys): adds `pre_announcement_max_days`; removes `pending_old_recheck_minutes` (DB key left in place and ignored).
- format `POST_SQL`: adds `preAnnouncementHold`.
- format `CoverageRows`: adds optional `held: string[]`.
- function `coverageFor`: a held source is `complete: false`. callers: `runCheck`, `loadStatus` (both updated); tests/check/coverage.tcs-32.test.ts calls it without `held`, same result.
- function `nodeHoldStatement`, function `heldFrom`: new in src/check/coverage.ts.
- function `runCheck`: one more statement in the same batch when a node dependency is checked.
- function `loadStatus`: one more statement in the same batch with `coverage: true`. callers: GET /v1/status, GET /status; home and badge left alone: they do not pass `coverage`.
- format `migrations/0034_node_preannounce_repair.sql`: new migration.

## Spec changes from comments

none

## Entry points

no user-facing entry point (API/cron change: the node-runtime cron, GET /v1/status, POST /v1/check and the /status page read the changed values; no new route, menu or screen).

## Tables looked at

- none: this plan adds no table. It adds no column. `node_runtime_posts` keeps its CHECK states; "abandoned" is `failed` with `next_check_at` NULL, which `toLedgerCounts` already reports as `failed_terminal`.

## Iron laws that apply

- Additive-only schema (repo rule 1): 0034 holds UPDATEs only. No DROP, no rename, no table rebuild (a new ledger state would need a CHECK rebuild, so none is added).
- Indexes and EXPLAIN (repo rule 2): the hold read uses `idx_node_runtime_posts_state_next`; the test asserts `EXPLAIN QUERY PLAN` names it on a seeded ledger of 500 rows. 12-month rows: `node_runtime_posts` about 62 (50 today, about 12 new posts a year, bounded by the feed); `sources` 12. Neither passes 100k.
- Retention: no new growing table. `node_runtime_posts` keeps "kept forever, bounded by the feed" (docs/RETENTION.md, T5).
- Idempotent ingestion (repo rule 3): unchanged; advisories still upsert on `(source, source_id)`. A re-read of the December post after it is `ok` is `unchanged`.
- DB-driven knobs (repo rule 5, BH-7945): `pre_announcement_max_days` is a seed row in `sources.config_json` with a code fallback in `NODE_DEFAULTS` that names the migration. The 24 h ceiling is met by the existing `pending_recheck_minutes` row (60); no new literal. The hold window reads `retry_incomplete_days` from the same row, with `NODE_DEFAULTS.retry_incomplete_days` bound as the fallback.
- Dedup before spend (repo rule 7): no metered call. nodejs.org reads are free; a pending post is read at most once per 60 minutes for at most 30 days (720 reads worst case), the same cadence as today's first 10 reads.
- Feed reads cheap (repo rule 8): +1 indexed `LIMIT 1` statement in an existing batch. No new round trip.
- Facts with a link (repo rule 10): advisories still come only from rated CVE headings of the post, with the post URL as reference. The 8 older CVE ids named in the December text are not emitted as new advisories (A1).
- UI iron laws (sortable headers, list over cards, drill-down): no UI change. The /status coverage table already shows `partial` for an incomplete row.
- De-AI, model ids, secrets, vendor seams: no LLM, no vendor client, no secret. The nodejs.org fetch in tests goes through the existing `createRuntimeFake` (0 network calls).

## Performance

- Reads: `runCheck` batch = cursor + candidate chunks + backfill coverage + source coverage + (node only) hold. `loadStatus` with coverage = sources + cursor + 2 ledger counts + backfill + osv config + hold. All in one `db.batch`, so they run as one round trip.
- Statement count: /v1/status 6 → 7. /v1/check with a node dependency +1; without one +0.
- Index: `idx_node_runtime_posts_state_next` (state prefix) for the hold read; the `sources` sub-select is a PK seek.
- Skeleton / loading.tsx: n/a (Workers API, server-rendered /status page).

## Edge cases

- Release text arrives on read 11 or later: still `pending`, read again, then `ok` with advisories (T2 test).
- Pre-announcement exactly 30 days old: still pending (rule is "older than"); 30 days + 1 minute: failed_terminal. Both cases tested.
- A failed_terminal abandoned row read again (parser rev bump or migration): no second warning.
- Legacy `empty` pre-announcement row (old 10-read cap) of the newest post: becomes `pending` again on its next read.
- Old pending rows (2019–2022, older than 365 days): read on their stored `next_check_at`; 9 become `ok` with unparsed-heading warnings (no advisories, as today's 2023 posts), 2 become failed_terminal. They are outside the 365-day window, so they never hold node coverage.
- A recent `failed` row whose `last_error` is an incomplete-post note: not a pre-announcement, does not hold coverage via this read (`hasUnreadRecent` keeps its existing role for the first `coverage_since`).
- Check with no node dependency: no hold statement; result unchanged.
- `retry_incomplete_days` missing from config_json: SQL falls back to the bound 365.
- A `<h3>` that is a sub-heading inside an `<h2>` CVE section of an old post would cut that section's body. Verified absent: all 12 feed posts that parse today give identical output with the change.

## System invariants

(a) Cross-run state: `node_runtime_posts` (PK `url`) stays the only store of per-post state; `sources.config_json` holds the knob; `sources.last_warning` keeps its "kept by a run with none" rule. No new store.
(b) Side effects: the only external effect is a GET to nodejs.org. Success: the ledger row is written after the advisories are stored (unchanged `write` order in `storeDocs`). Failure of the fetch: unchanged `fetchHtml` paths. A pending read writes `pending` with a next check; it never writes `ok` without advisories stored. "Stamped done without delivery" cannot happen: `ok` is written only by `storeDocs` after the upserts.
(c) Adversarial negatives for the hold matcher (it gates a client-visible `complete` flag): must NOT hold coverage — an `ok` row; a recent `failed` row with an incomplete-post note; a recent `empty` row with note "no CVE headings …"; a pending row published 400 days ago; an abandoned pre-announcement row published 400 days ago. Must hold — a pending row published 2 days ago; a failed_terminal row with the T2 note published 40 days ago; a legacy `empty` row with "pre-announcement with no release after 10 reads" published 5 days ago. All in the T3 test.
(d) Neighbours: the node-runtime cron and `max_posts` (20 in prod): the repair makes up to 5 rows due at once, under the cap. The newest-post re-read rule (`selectDue`) is unchanged. `hasUnreadRecent`/`markCoverage` are unchanged (write-once `coverage_since`). The social lane (TCS-106) posts critical runtime advisories: the 17 December advisories are high/medium/low, so the social threshold for "critical" is not met (no burst of posts); the executor confirms the social lane's severity filter by reading src/social before claiming this.

## Requirements coverage

| Ticket words | Task | File | Test |
|---|---|---|---|
| "A pre-announcement post is never abandoned by a read count" | T2, T6 | src/ingest/node-runtime.ts | node-runtime.tcs-109 "pre-announcement: 11 reads then release"; ledger tcs-69 "pending cap" (changed) |
| "Keep reading it on each run (a backoff is fine, at most 24 h between reads)" | T2 | src/ingest/node-runtime.ts | node-runtime.tcs-109 "pre-announcement: next_check_at = now + 60 min on every read, read 0 times at +59 min" |
| "until the post contains a release" | T1, T2 | src/ingest/runtime-text.ts, src/ingest/node-runtime.ts | node-runtime.tcs-109 "pre-announcement: 11 reads then release" (ledger `ok`, advisories stored) |
| "or until it is older than 30 days. Past 30 days, mark it `failed_terminal` with a warning" | T2, T4 (knob seed) | src/ingest/node-runtime.ts, migrations/0034 | node-runtime.tcs-109 "pre-announcement: older than 30 days is failed_terminal with one warning" |
| "node coverage in `/v1/status` … must not read `complete: true`" | T3 | src/check/coverage.ts, src/site/data.ts | coverage-hold.tcs-109 "/v1/status node complete false while pending" |
| "… and in the `coverage` block of `/v1/check`" | T3 | src/check/coverage.ts, src/check/run.ts | coverage-hold.tcs-109 "/v1/check coverage node complete false; node dep reported partial_coverage" |
| "One-time repair … `december-2026-security-releases`, `november-2026-security-releases` … back to pending" | T4 | migrations/0034 | node-runtime.tcs-109 "repair migration: Dec and Nov rows pending and due" |
| "… and the 3 `failed_terminal` ledger rows back to pending" | T4 | migrations/0034 | node-runtime.tcs-109 "repair migration: failed_terminal rows pending; failed_retrying row untouched" |
| "Keep the existing ledger and its `ok/empty/pending/failed_*` counts" | T4, T5 | migrations/0034 (UPDATE only), docs/RETENTION.md | node-runtime.tcs-109 "status ledger counts keep the 5 keys" |
| "a post that is a pre-announcement for 11 reads and then becomes a release is ingested on the read after the change (advisories stored, ledger row `ok`)" | T1, T2 | as above | node-runtime.tcs-109 "pre-announcement: 11 reads then release" |
| "while a pre-announcement row is pending, the node coverage row is not `complete`" | T3 | as above | coverage-hold.tcs-109 |
| "A fixture of the real December 2026 post parses to 25 CVE ids with fixed versions for 22.x, 24.x and 26.x" | T1 | tests/fixtures/node-runtime/2026-12-09.tcs-109.html | node-runtime.tcs-109 "december fixture" (A1) |
| "The November post … may have the same gap. Check it." | T1, T4 | fixture 2026-11-11.tcs-109.html, migrations/0034 | node-runtime.tcs-109 "november fixture: 16 CVE headings" |
| "After deploy: `GET …/v1/events/cve/CVE-2026-143941` returns 200, and `node-runtime.last_warning` is null" | T1, T2, T4 | migrations/0034 step 3 | post-deploy probe (not runnable here; A4) |
| NEGATIVE: stop "pre-announcement with no release after 10 reads, not read again" | T2 removes the branch | src/ingest/node-runtime.ts | node-runtime.tcs-109 "no read-cap warning after 11 reads" |
| Out of scope: KEV, scripts/launch-check.sh | none | none | no file under src/ingest/kev.ts or scripts/ in the diff |

## Acceptance tests

`tests/ingest/node-runtime.tcs-109.test.ts` (vitest, `@cloudflare/vitest-pool-workers`, `createRuntimeFake`, own ledger rows with unique URLs per case, `clearNodeLedger` in `beforeEach`):
1. "december fixture": `parseNodeSecurityPost(2026-12-09.tcs-109.html)` gives 17 rated CVE headings, 0 unparsed; `fixed` = {22: 22.24.0, 24: 24.24.0, 26: 26.15.0}; CVE-2026-143941 is `high` on lines [22, 24, 26]; `isNodePreAnnouncement` is false; the page text holds 25 distinct CVE ids, and the 8 not in a heading are the list in "Finding". `normalizeNodePost` with `index-since-2026-11.tcs-109.json` gives 17 docs, `incomplete: false`.
2. "november fixture": 16 rated CVE headings, fixed {22: 22.23.5, 24: 24.22.3, 26: 26.13.1}, not a pre-announcement.
3. "pre-announcement: 11 reads then release": a feed post published NOW-9 days served with `2026-10-14-pre.html` for 11 runs 60 min apart (default `max_attempts` 10): every row is `pending`, attempts 1..11, no warning containing "not read again"; run 12 serves `2026-10-21.html` → ledger row `ok`, 10 advisories stored. Mutation check: restoring the `n >= max_attempts` branch makes this red.
4. "pre-announcement: backoff": after a read, `next_check_at` = now + 60 min; a run at +59 min does not fetch the post; a run at +61 min does.
5. "pre-announcement: older than 30 days": a pre-announcement published NOW-31 days → `state: failed`, `next_check_at: null`, `last_error` contains ": pre-announcement with no release after 30 days"; warnings = one line; a run at +30 days does not fetch it and adds no warning. Edge: published NOW-30 days + 1 h → `pending`.
6. "pre-announcement: knob": `pre_announcement_max_days: 5` in config → a post 6 days old is failed_terminal.
7. "repair migration": seed rows (Dec `empty` with the legacy note, Nov `empty`, 3 failed with NULL next check, 1 failed with a next check, 1 ok); run each statement of `migrations/0034_node_preannounce_repair.sql` (raw import); Dec, Nov and the 3 rows are `pending`, attempts 0, `next_check_at <= now`; the retrying failed row and the ok row are unchanged; `last_warning` with the pre-announcement text is NULL, another warning text is kept; the knob is 30 and an edited value (7) is not overwritten. Then a run with the December fixture served makes Dec `ok` and `GET /v1/events/cve/CVE-2026-143941` returns 200.
8. "status ledger counts keep the 5 keys": GET /v1/status node-runtime `ledger` has exactly ok, empty, pending, failed_retrying, failed_terminal.

`tests/routes/coverage-hold.tcs-109.test.ts` (through the production routes, `get`/`post` helpers of tests/routes/seed.tcs-3):
1. node `coverage_since` set, no ledger row → /v1/status node `complete: true` (baseline).
2. + a pending row published 2 days ago → /v1/status node `{since: <stored>, complete: false}`; /status HTML node row shows `partial`.
3. Same seed → POST /v1/check with `node 24.3.0`: `coverage` node `complete: false`; with no node advisory hit, the dependency is in `skipped` with `partial_coverage`.
4. Negatives (system invariant c): ok row; recent failed incomplete-post row; recent empty "no CVE headings" row; pending row 400 days old; abandoned row 400 days old → `complete: true`.
5. Positives: failed_terminal row with the T2 note 40 days old; legacy empty "after 10 reads" row 5 days old → `complete: false`.
6. Check with only an npm dependency: the batch has no hold statement (spy on `db.batch` statement count or assert result equality and no node coverage row).
7. `EXPLAIN QUERY PLAN` of `POST_SQL.preAnnouncementHold` on 500 seeded ledger rows names `idx_node_runtime_posts_state_next`.

Suites at regression risk: tests/routes/status-coverage.tcs-32.test.ts, tests/check/coverage.tcs-32.test.ts, tests/routes/backfill-plan.tcs-32.test.ts, the node-runtime tcs-6/30/32/69/76 suites, tests/worker/migrations.tcs-1.test.ts, tests/routes/site-plan.tcs-10.test.ts.

## QA screens

- GET https://tocsin.sh/v1/status: node-runtime `last_warning`, `ledger` counts, node `coverage.complete`.
- GET https://tocsin.sh/status: Coverage table node row (`complete` / `partial`).
- GET https://tocsin.sh/v1/events/cve/CVE-2026-143941 and /v1/events/cve/CVE-2026-144283: 200 after the first cron run past deploy.
- POST https://tocsin.sh/v1/check with `node 24.3.0`: the December CVEs are in `affected`.
No browser flow: these are JSON and server-rendered pages.

## ASSUMPTIONS

- A1. "parses to 25 CVE ids": the December page holds 25 distinct CVE ids, but 8 of them are older CVEs named in the text ("Incomplete fix for CVE-2026-106072", "after CVE-2026-123872", …). The post has 17 rated CVE headings, and those are the 17 new CVEs. I assume the test asserts 17 emitted CVEs plus 25 distinct ids on the page. Other reading: emit 25 advisories; I rejected it because the 8 older ids have no rating or fixed version in this post (repo rule 10) and most are already owned by the November post.
- A2. "While any pre-announcement is pending or abandoned": I bound the hold to posts published within `retry_incomplete_days` (365, the existing "recent" window). Without a bound, the 2 real pre-announcements from 2019-12-18 and 2021-08-31 (no release on their URL) would hold node coverage at `partial` forever. Other reading: no bound; then prod node coverage is permanently `partial`.
- A3. No `NODE_PARSER_REV` bump. The `<h3>` change gives identical output on every feed post that parses today, so a bump would only re-read 50 posts. December and November are reset by the migration. Other reading: bump to "5" (TCS-30/76 precedent), which re-reads every feed post over 3 runs and re-warns the old posts.
- A4. "`node-runtime.last_warning` is null" after deploy: the migration clears the pre-announcement warning. The 3 reset failed_terminal rows are old (`failTerminal` runs only for posts older than 365 days or a bad link), so their re-read will likely write their old warning again, and 9 old pending 2020–2022 posts now show unrated `<h3>` CVE headings and warn once when next due. So `last_warning` can be non-null for reasons that are not this bug. The done check is: `last_warning` does not name december-2026 or november-2026, and CVE-2026-143941 returns 200. Other reading: suppress warnings for posts older than 365 days; I did not, because it changes behavior the ticket does not ask about.
- A5. Backoff: a fixed 60 minutes (existing `pending_recheck_minutes` row) for the whole 30 days; it meets "at most 24 h". Other reading: a growing backoff up to 24 h; not needed.
- A6. `pending_old_recheck_minutes` is removed from `NODE_DEFAULTS` because no code reads it after T2. Its key stays in the DB row and is ignored. Other reading: keep it as dead config.
- A7. KIND bug (board label hotfix). I agree: three defects, each with a red test today.

## Sibling claims (not touched)

/root/harness/state/claims/tocsin/ is empty. No open PR on Fortunian/tocsin.

## Design collisions

None: no commit on origin/main since 608b877 and no open PR.

KIND: bug

## Design collision check (BH-5791)

Checked 10 listed and 0 derived symbols against main 608b877a454d..608b877a454d and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size

FILES: 7
LINES: 120
DIFF_KB: 200

(DIFF_KB is mostly the two recorded `<main>` fixture slices: December 81,349 bytes and November 75,948 bytes, measured on the planning recordings. The full pages are 330-345 KB and must not be committed whole; the README rule slices them. Product code only: FILES 7, LINES 120.)

SIZE: M
