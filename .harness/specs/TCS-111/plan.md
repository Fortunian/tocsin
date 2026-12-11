# Plan: TCS-111 — cov-count uses live stored and live skipped counts

Ticket: Fortunian/tocsin#111 (TCS-111). Base: origin/main 608b877.
ALREADY ON MAIN? No. `git log origin/main --since=2026-12-11T20:46:49Z` is empty; no commit touches `scripts/launch-check.sh`, `src/site/data.ts` or adds a live count.

## Spec changes from comments
- 7636639811 liorwn (newest): no cross-repo read; DROP the alert step (`.github/workflows/launch-check.yml` is not touched); scope is only (1) `/v1/status` coverage reports live stored and live skipped per ecosystem, (2) `cov-count` uses the live figures with the same 90 percent threshold, (3) a real gap goes in the PR body as the ticket body describes. Remove the alert-step acceptance test; keep the two `cov-count` fixture tests. Delivered by T1 to T6; the alert step and its test are not built.
- 7636534800 board-harness-board: asked whether the build may read `Fortunian/board-harness-console`. Superseded by 7636639811 (answer: no). No scope of its own.

## Findings (read before the plan; source: live OSV bucket and https://tocsin.sh/v1/status at 2026-12-11 23:05Z)
- `/v1/status` coverage `imported` is `backfill.imported + backfill.unchanged` (`src/site/data.ts:170`). Only `POST /v1/internal/import` writes it (`src/routes/internal-import.ts:39`). The 10-minute OSV cron (`src/ingest/osv.ts` `run`) never touches `backfill`. So the number is frozen at the October run. That is fault 1.
- `skipped` is frozen the same way. npm: backfill `skipped` 223,159; the npm `modified_id.csv` now has 234,335 ids, of which 225,996 are `MAL-`. So npm want = 234,335 - 223,159 = 11,160 includes about 2,837 new `MAL-` ids that Tocsin skips on purpose. Real npm want is at most 8,339, and 7,536 (frozen) is already 90.4 percent of it. The npm FAIL is skip accounting, not an ingest gap.
- The incremental cron skips `MAL-` before fetch (`src/ingest/osv.ts:395`), and it STORES withdrawn records (normalizeOsv has no withdrawn check). The backfill skipped both. So after the backfill, the only skip that keeps growing is the prefix skip (`skip_id_prefixes`, default `MAL-`).
- Alpine CSV now 12,031 ids, 0 `MAL-`; Debian 80,532, 0 `MAL-`. Their gap needs the live stored count to judge (T6).

## Design
A daily snapshot, not a count per request. `/v1/status` stays one D1 batch with the same statement count.
- New cron `29 5 * * *` (`COVERAGE_COUNT_CRON`), 48 minutes before the nightly launch-check (06:17Z). Its own trigger, so the daily retention cron (`41 4 * * *`) and its tests do not get a network fetch.
- The job `runCoverageCounts` (new file `src/cron/coverage-counts.ts`), per enabled OSV ecosystem (osv `sources.config_json`, `readConfig`):
  - live stored = distinct bare OSV ids stored for the ecosystem: `SELECT COUNT(DISTINCT CASE WHEN instr(s.source_id,'#') > 0 THEN substr(s.source_id, 1, instr(s.source_id,'#') - 1) ELSE s.source_id END) AS stored FROM advisories a JOIN advisory_sources s ON s.advisory_id = a.id AND s.source = 'osv' WHERE a.ecosystem = ?1`. Distinct base id, because a Debian or Alpine record writes one doc per release (`DSA-1#Debian:12/openssl`), and OSV's CSV counts ids, not docs. It counts backfill and incremental rows alike.
  - live skipped = `MAX(backfill.skipped, prefixed ids in the current <eco>/modified_id.csv)`. The prefix count is exact and live. The non-prefix skips (withdrawn, not-enabled) were counted only at backfill time and are not split out from the prefix skips in that column; they do not grow after the backfill (the cron stores withdrawn records). MAX never counts a skip twice; it can only undercount, which makes the check stricter, never looser (ASSUMPTIONS A2).
  - writes `backfill.live_stored`, `backfill.live_skipped`, `backfill.live_at` with one `UPDATE ... WHERE ecosystem = ?` per ecosystem in one `db.batch`. An ecosystem with no backfill row is not created (0 rows updated; status shows null live figures).
  - The CSV is read as a stream and counted line by line (total lines, lines whose id starts with a skip prefix). No row cap (npm is 234,335 rows, over `max_csv_rows` 200,000 of the listing path, which is a different reader). A CSV fetch error for one ecosystem leaves that ecosystem's live columns and `live_at` as they were, logs one JSON error line, and the other ecosystems still write. A D1 error throws and fails the cron run.
- `/v1/status` coverage rows gain `live_stored`, `live_skipped`, `live_at` beside `imported` and `skipped` (backfill figures unchanged). Runtime rows: all three null. OSV ecosystem with no row or no snapshot yet: null.
- `scripts/launch-check.sh` `cov-count` reads `live_stored` and `live_skipped`: want = osv ids - live_skipped, same `COV_MIN_PCT` (90) and `COV_SMALL_IDS` (50) rules. It prints `cov-count: <eco> <live> of <want> (<n> OSV ids, <s> skipped, backfill <imported>, live at <ts>, needs <all|N%>)`, and a FAIL names `<eco> <live> of <want>`. A null live figure FAILs the ecosystem as `(no live count in /v1/status)`, as a missing `skipped` does today. A `live_at` older than `COV_LIVE_MAX_AGE_HOURS` (env knob, default 48) FAILs the ecosystem as `(live count from <ts>, older than 48 h)`, so a stopped snapshot job cannot freeze the check again.

## Files to touch
- `migrations/0034_backfill_live_counts.sql` (create; use the next free number at build time)
- `src/cron/coverage-counts.ts` (create)
- `src/cron/run.ts`
- `wrangler.toml`
- `src/site/data.ts`
- `site/status.ts` (type `CoverageRow` only; the HTML page is not changed)
- `scripts/launch-check.sh`
- `docs/API.md` (edit the `/v1/status` `coverage` sentence and example in place)
- `docs/RETENTION.md` (edit the `backfill` paragraph in place)
- `tests/launch/launch-check.tcs-111.test.ts` (create)
- `tests/cron/coverage-counts.tcs-111.test.ts` (create)
- `tests/routes/status-live.tcs-111.test.ts` (create)
- `tests/launch/launch-check.tcs-91.test.ts`
- `tests/launch/launch-coverage.tcs-32.test.ts`
- `tests/routes/status-coverage.tcs-32.test.ts`

## Tests that must change
- `tests/launch/launch-check.tcs-91.test.ts`: its fake `/v1/status` gives only `imported`/`skipped`; cov-count now reads `live_stored`/`live_skipped`/`live_at`, so each fixture adds those fields with the same numbers (the asserted cov lines keep their counts; the printed line gains the backfill and live-at fields).
- `tests/launch/launch-coverage.tcs-32.test.ts`: cov-count now needs the live snapshot; after the backfill the test runs `worker.scheduled({ cron: "29 5 * * *" })` with the osv `csv_base` pointed at its local OSV fake, then runs launch-check. The asserted outcomes (8 of 8, `npm 3 of 12` FAIL) stay.
- `tests/routes/status-coverage.tcs-32.test.ts`: its `toEqual` pins the whole coverage row; each row gains `live_stored: null, live_skipped: null, live_at: null`. Nothing else changes.

## Verify (run, not edited)
- `npx vitest run tests/cron/deliveries-retention.tcs-11.test.ts tests/cron/action-reports-retention.tcs-101.test.ts tests/cron/run.tcs-2.test.ts` (the daily cron and the ingest cron routing do not change)
- `npx vitest run tests/routes/backfill-plan.tcs-32.test.ts tests/routes/internal-import.tcs-32.test.ts tests/routes/status-ledger.tcs-50.test.ts`
- `npx vitest run tests/launch/launch-check.tcs-14.test.ts`
- `npm run typecheck`, then `npm test` (one heavy check at a time, never in the background)
- `grep -rn "17 3 1 \* \*\|crons" tests | grep -v fixtures` (find any test that pins the wrangler cron list; if one exists, it goes under Tests that must change)

## Tasks

### T1. Migration: live columns on `backfill`
`ALTER TABLE backfill ADD COLUMN live_stored INTEGER; ... live_skipped INTEGER; ... live_at TEXT;` Additive, nullable, no default. Header comment: writer (`src/cron/coverage-counts.ts`), reader (`src/site/data.ts` STATUS_BACKFILL_SQL), index note (every read and write is by PK `ecosystem` or a full read of a 12-row table; no new index), retention (overwritten in place, no growth).
VALIDATE: `npm run migrate:local` exits 0, and `npx vitest run tests/cron/coverage-counts.tcs-111.test.ts` reads the three columns.
SATISFIES: "`/v1/status` coverage reports, per ecosystem, a live count of stored advisories ... and a live skipped count" (the store for the live figures).

### T2. Snapshot job `runCoverageCounts`
New `src/cron/coverage-counts.ts`: `export const COVERAGE_COUNT_CRON = "29 5 * * *"`, `LIVE_STORED_SQL` (above), `countCsvIds(fetchFn, csvBase, eco, prefixes): Promise<{ total; prefixed }>` (streamed, `<base>/<encodeURIComponent(eco)>/modified_id.csv`, second CSV field is the id, blank lines ignored), `runCoverageCounts(env, now, fetchFn = fetch)`. Reads in parallel: osv config + backfill rows (one batch), then per ecosystem `LIVE_STORED_SQL` and `countCsvIds` all under one `Promise.all`. Writes one batch of UPDATEs. `live_at` is `now` as ISO with whole seconds (`2026-12-12T05:29:00Z`) so jq `fromdateiso8601` parses it. Logs one JSON line `{lane:"coverage-counts", ecosystems, written, csv_errors}`.
VALIDATE: `npx vitest run tests/cron/coverage-counts.tcs-111.test.ts`
SATISFIES: "a live count of stored advisories (backfill plus incremental ingest) and a live skipped count (withdrawn, MAL-)".

### T3. Cron route
`wrangler.toml` crons gain `"29 5 * * *"` (with its comment line). `src/cron/run.ts` routes `COVERAGE_COUNT_CRON` to `runCoverageCounts(env, new Date())` and returns, BEFORE the ingest fallthrough (any unknown cron runs the ingesters today).
VALIDATE: `npx vitest run tests/cron/coverage-counts.tcs-111.test.ts -t "runCron"` (runCron with `29 5 * * *` writes live columns and runs no ingester: an injected registry ingester is never called).
SATISFIES: "a live count ... (backfill plus incremental ingest)" (the figures stay live day to day).

### T4. `/v1/status` coverage fields
`src/site/data.ts`: `STATUS_BACKFILL_SQL` selects `live_stored, live_skipped, live_at`; each OSV coverage row adds them (null when no row), runtime rows null. `site/status.ts` `CoverageRow` gains the three fields (types only). Same `db.batch`, same statement count.
VALIDATE: `npx vitest run tests/routes/status-live.tcs-111.test.ts tests/routes/status-coverage.tcs-32.test.ts`
SATISFIES: "`/v1/status` coverage reports, per ecosystem, a live count ... beside the backfill figures."

### T5. `cov-count` uses the live figures
`scripts/launch-check.sh`: the jq line reads `live_stored`, `live_skipped`, `live_at`, `imported`; rules as in Design; new env knob `COV_LIVE_MAX_AGE_HOURS` (default 48) in the header list and the whole-number preflight loop; header comment for cov-count rewritten. `COV_MIN_PCT` default stays 90.
VALIDATE: `npx vitest run tests/launch/launch-check.tcs-111.test.ts tests/launch/launch-check.tcs-91.test.ts tests/launch/launch-coverage.tcs-32.test.ts`
SATISFIES: "`cov-count` in `scripts/launch-check.sh` uses the live figures: `stored / (osv ids - skipped)`, same 90 percent threshold, same rule for ecosystems under 50 ids."

### T6. Gap report in the PR body (read-only investigation, no code)
1. For each ecosystem in the ticket's FAIL line (Alpine, crates.io, Debian, Hex, npm, RubyGems): count the current CSV ids and prefixed ids (curl the public OSV bucket).
2. Estimate live stored before deploy: sample 200 non-prefixed ids per ecosystem at random from the CSV; for each, probe `https://tocsin.sh/v1/events/cve/<CVE>` for ids that carry a CVE (`ALPINE-CVE-*`, `DEBIAN-CVE-*`, GHSA/RUSTSEC aliases via `https://api.osv.dev/v1/vulns/<id>`) and look for an osv source with that id. Report found/sampled per ecosystem, and 5 missing ids each.
3. Alpine jump (under 5,300 ids on 2026-10-24 to 10,572 on 2026-11-04): group the Alpine CSV ids by prefix and by `modified` date; state what OSV added and whether the 10-minute cron (100 ids per tick, `page_size` 25 x `max_pages` 4) took them in.
4. State the cause per ecosystem: incremental ingest, or skip accounting. Write "estimate from a sample of N, exact figures after the first 05:29Z run" where it is an estimate. Read-only: GET requests only, no prod DB access.
VALIDATE: the PR body has a `## Coverage gap report` section with one row per ecosystem (count, sample size, 5 missing ids or "none in sample") and an Alpine-jump paragraph.
SATISFIES: "Report the gap in the PR body with the count per ecosystem and a sample of 5 missing ids each, and say whether the incremental OSV ingest or the skip accounting causes it. ... explain that jump."

### T7. Docs in place
`docs/API.md`: the `/v1/status` example row and the `coverage` sentence name `live_stored`, `live_skipped`, `live_at`. `docs/RETENTION.md` `backfill` paragraph: the three live columns, written daily by the 05:29Z job, overwritten in place, no growth.
VALIDATE: `grep -n "live_stored" docs/API.md docs/RETENTION.md` prints a line from each file.
SATISFIES: "`/v1/status` coverage reports ... beside the backfill figures" (the documented API shape matches the response).

## Iron laws as they apply
- Additive schema: 3 nullable `ADD COLUMN`; nothing dropped or renamed. Not Supabase; RLS n/a (D1).
- Indexes: no new table. The new count query uses `idx_advisories_ecosystem_cursor` (ecosystem = ?) and `idx_advisory_sources_advisory_id` (advisory_id = ?); the backfill UPDATE uses PK `ecosystem`. `tests/cron/coverage-counts.tcs-111.test.ts` runs `EXPLAIN QUERY PLAN` on a seeded DB and asserts `SEARCH` on both tables and no `SCAN` of either.
- No per-row correlated subquery: one join, one aggregate per ecosystem.
- Retention: no new growing table; the three columns are overwritten in place on at most one row per enabled ecosystem (12 today).
- DB-driven config: the ecosystem list, `skip_id_prefixes` and `csv_base` come from the osv `sources` row (`readConfig`). No new worker limit. The cron time lives in `wrangler.toml` like the other triggers. The launch-check knob is an env var with a default, as every existing launch-check knob is (the script has no DB).
- Dedup before spend: no metered call. The OSV bucket is a free public read; one fetch per ecosystem per day.
- Feed reads cheap (repo rule 8): `/v1/status` does not gain a statement or a scan.
- Deterministic (rule 6): counts only. No LLM. De-AI n/a (no prose surface).
- No model id, no secret, no new env var on the worker. `COV_LIVE_MAX_AGE_HOURS` is a launch-check env var with a default; the workflow does not need it set.
- UI rules (sortable headers, list over cards, drill-down): n/a, no screen change.
- Scalable tests: the only vendor touched is the OSV bucket. Seam: `fetchFn` argument of `runCoverageCounts` (default global `fetch`), the same injection the ingesters use (`IngestContext.fetch`). Fake: a map of URL to CSV text in each test; an unknown URL throws. Contract test: none added (no OSV contract suite exists in this repo; the cron's OSV reader already runs against the live bucket in prod). Tests seed their own rows with ids unique per test.

## Performance (BH-6946, performance at scale)
- `/v1/status`: reads unchanged in number (same batch, 3 more columns of the ≤12-row `backfill` table). Statement count unchanged. No skeleton (JSON route).
- Snapshot job reads, per run: 1 batch (osv config + backfill rows), then in parallel 12 `LIVE_STORED_SQL` statements and 12 CSV fetches, then 1 batch of ≤12 UPDATEs. About 14 D1 calls.
- Tables and 12-month rows: `advisories` about 260k now, about 400k in 12 months; `advisory_sources` (source `osv`) about 300k now, about 450k in 12 months; `backfill` 12. The count reads each ecosystem's rows once a day through the indexes above (about 2 x 450k row reads per day in 12 months), returns 1 row per ecosystem, and is never on a request path. Not a per-request scan.
- CSV memory: streamed and counted line by line, so the npm CSV (234k lines, about 12 MB) is never held whole.

## Entry points
- no user-facing entry point: the change surfaces only in the existing `/v1/status` JSON (new fields on existing rows) and in the operator script `scripts/launch-check.sh`. The `/status` HTML page: no change, because the ticket asks for the JSON coverage figures only.

## Tables looked at
- none: this plan adds no table. It adds 3 columns to `backfill` (one row per OSV ecosystem, already the coverage row of each ecosystem). Looked at and not used: `sources` (one row per ingester, not per ecosystem); `settings` (operator knobs, not measured figures); KV `CURSORS` (ingest cursors; a count there has no SQL reader and no schema).

## Shared files
- `docs/API.md` and `docs/RETENTION.md`: this repo has no `docs/api/` or `docs/database/` folder. The edit changes the existing `/v1/status` coverage sentence and the existing `backfill` paragraph in place; it adds no line at the end.
- `wrangler.toml` crons: one string added to the existing list in time order, with one comment line.

## Changed symbols
- route `GET /v1/status`: each `coverage` row gains `live_stored`, `live_skipped`, `live_at`.
- function `loadStatus`: coverage rows carry the live figures. callers: left alone: `/status` page and the badge read fields they already read; the badge does not pass `coverage`.
- format `STATUS_BACKFILL_SQL`: selects the three live columns.
- format `CoverageRow` (site/status.ts): three new fields.
- function `runCron`: routes `29 5 * * *` to the snapshot job.
- function `runCoverageCounts`: new.
- function `countCsvIds`: new.
- format `backfill` table: three new columns.
- verb `scripts/launch-check.sh` cov-count: reads the live figures; new line format; new env knob `COV_LIVE_MAX_AGE_HOURS`.
- format `wrangler.toml` `[triggers] crons`: one more cron.

## Sibling claims (not touched)
- `/root/harness/state/claims/tocsin/` is empty at plan time.

## Design collisions
- `GET /v1/status`: combine — PR #112 (TCS-109) makes the node coverage row `complete: false` while a recent pre-announcement is held, and this plan adds `live_stored`, `live_skipped`, `live_at` to every coverage row; the two changes touch different fields, so each row carries both (node row: `complete` from the hold, the three live fields null). `tests/routes/coverage-hold.tcs-109.test.ts` picks only `ecosystem`, `since`, `complete`, so the new fields do not break it.
- `loadStatus`: combine — on main the coverage batch is now `[STATUS_BACKFILL_SQL, OSV_CONFIG_SQL, nodeHoldStatement]` and the result is destructured as `[backfillRes, cfgRes, holdRes]`; T4 keeps that order and statement count (the base for "same statement count" is the 3-statement batch on main, not the 2-statement batch at 608b877) and only adds the live columns to the `backfill` row type and the OSV `.map`, leaving `held: heldFrom(holdRes)` as it is.
- `STATUS_BACKFILL_SQL`: combine — PR #112 does not change this SQL; it only adds a statement after it in the same batch. T4 appends `live_stored, live_skipped, live_at` to its SELECT list as planned.
- `CoverageRow`: combine — PR #112 does not change the type in `site/status.ts`; its `held` field is on `CoverageRows` in `src/check/coverage.ts`, a different type. T4 adds the three nullable live fields to `CoverageRow` as planned.
- `backfill`: combine — PR #112 takes migration number `0034` (`0034_node_preannounce_repair.sql`, UPDATEs only, no `backfill` change) and edits `docs/BACKFILL.md` and `docs/RETENTION.md` for node only. T1 uses the next free number (`0035_backfill_live_counts.sql`, or higher if another merge took it), `tests/worker/migrations.tcs-1.test.ts` gains that file in its migration list, and T7 edits the `backfill` paragraph of `docs/RETENTION.md` on top of the main version.

## ASSUMPTIONS
- A1. "Live stored" counts distinct OSV ids (bare id, `#` suffix stripped) per ecosystem, not advisory rows. Reason: OSV's CSV counts ids, and Debian/Alpine write one row per release. Other reading: count rows; that would overcount Debian about 2.7 times and hide a real gap.
- A2. "Live skipped" = MAX(backfill skipped, prefixed ids in today's CSV). Reason: only the prefix skip grows after the backfill, and the backfill column does not split prefix from withdrawn skips. MAX never double-counts, so the check can only be stricter. Other reading: a per-id skip ledger table written by the cron and the import route; that needs a new table of about 230k npm `MAL-` rows that grows each day, and still cannot recover the October per-id skips.
- A3. The live figures are a daily snapshot (05:29Z), not computed per request. Reason: a per-request count reads about 300k rows on every `/v1/status` call (repo rule 8). Other reading: count on each request.
- A4. A missing or stale (`COV_LIVE_MAX_AGE_HOURS`, default 48) live figure FAILs the ecosystem in cov-count. Reason: a silent fallback to the frozen backfill number is the fault this ticket fixes. Other reading: fall back to `imported`.
- A5. A separate cron trigger, not a new job inside the `41 4 * * *` retention cron. Reason: the retention cron tests call `runCron` with that cron and must not get a network fetch; and a CSV fault must not fail retention. Other reading: one more job in the `Promise.allSettled` list.
- A6. The gap report before deploy is a sample estimate (T6), because exact live figures exist only after the first 05:29Z run on prod and this box has no prod DB read. The PR body says which numbers are estimates.
- A7. No alert step and no edit to `.github/workflows/launch-check.yml` (Lior, comment 7636639811).

```pr-body-requires
## Coverage gap report <- T6
## ASSUMPTIONS <- plan ASSUMPTIONS section
TEST-CHANGE: <- Tests that must change (3 lines)
```

## Reproduction
REPRO: npx vitest run tests/launch/launch-check.tcs-111.test.ts -t "live stored 190 of 200 passes"
OBSERVED: cov-count reads `imported` (the backfill figure, 100) and prints `FAIL cov-count: ... npm 100 of 200`, exit 1; on prod every nightly run since 2026-11-04 fails the same way (`npm 7536 of 11160`).
EXPECTED: cov-count reads `live_stored` 190 of want 200 (95 percent, over 90) and prints `ok cov-count`.
ROOT CAUSE: scripts/launch-check.sh:236 (cov-count reads `.imported` and `.skipped`), fed by src/site/data.ts:170 (`imported` = `backfill.imported + backfill.unchanged`, written only by POST /v1/internal/import at src/routes/internal-import.ts:256; the OSV cron never updates it).
BLAST RADIUS: `loadStatus` callers `src/routes/status.ts:11` (`/v1/status`), `src/routes/site.ts:28` (`/status` page, reads `imported` only), `src/routes/site.ts:35` (badge, no coverage); `STATUS_BACKFILL_SQL` reader `src/site/data.ts` only; `runCron` callers `src/index.ts` scheduled handler and the cron tests; `scripts/launch-check.sh` run by `.github/workflows/launch-check.yml` (not edited) and `tests/launch/*`. Graph not available on this box; callers found with grep.

## System invariants
- (a) Cross-run state: the live figures live in `backfill` (natural key `ecosystem`, PK). Each run overwrites them; nothing dedups or watermarks on them. Not config JSON.
- (b) External side effect: one GET per ecosystem to the OSV bucket per day. Success: that ecosystem's `live_stored`, `live_skipped`, `live_at` written in one batch with the others. CSV failure: that ecosystem's three columns not written (old `live_at` stays, so launch-check flags it after 48 h), one error log line. D1 failure: nothing written, the cron run throws. A new `live_at` is written only with both new figures, in the same UPDATE, so a fresh timestamp over an old count cannot happen.
- (c) Matcher negatives (cov-count gates only a red/green report, not an irreversible action; listed for the tests): 179 of 200 (89.5 percent) must FAIL; 49 of 49 ids with 1 missing (small ecosystem) must FAIL; `live_stored` null must FAIL, not pass on `imported`; `live_at` 49 h old must FAIL; a high `imported` (backfill) with a low `live_stored` must FAIL. Count query negatives: rows of source `nvd`/`github-advisories` are not counted; a suffixed `DSA-1#Debian:12/x` and its bare `DSA-1` count once; an `npm` row does not count for `PyPI`.
- (d) Neighbors: the ingest cron (`*/10`) also writes `advisories`/`advisory_sources`; the snapshot reads them without a lock and counts what is committed (a count a few rows off at 05:29Z is fine). `runCron` falls through to the ingesters for an unknown cron, so the new cron is routed before that line (T3 test). `POST /v1/internal/import` upserts `backfill` with named columns (`BACKFILL_UPSERT_SQL`) and never touches the live columns; the snapshot UPDATE touches only the live columns. Launch-check runs at 06:17Z, 48 minutes after the snapshot.

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "`/v1/status` coverage reports, per ecosystem, a live count of stored advisories (backfill plus incremental ingest)" | T1, T2, T4 | src/cron/coverage-counts.ts, src/site/data.ts | tests/cron/coverage-counts.tcs-111.test.ts (backfill row + cron-only row both counted), tests/routes/status-live.tcs-111.test.ts |
| "and a live skipped count (withdrawn, MAL-)" | T2, T4 | src/cron/coverage-counts.ts | tests/cron/coverage-counts.tcs-111.test.ts (prefixed CSV ids counted; MAX with backfill skipped) |
| "beside the backfill figures" | T4 | src/site/data.ts | tests/routes/status-live.tcs-111.test.ts (`imported` and `skipped` unchanged next to the live fields) |
| "`cov-count` ... uses the live figures: `stored / (osv ids - skipped)`" | T5 | scripts/launch-check.sh | tests/launch/launch-check.tcs-111.test.ts |
| "same 90 percent threshold" / "do not lower the threshold" (negative) | T5 | scripts/launch-check.sh | tests/launch/launch-check.tcs-111.test.ts (179 of 200 FAILs with default knobs) |
| "same rule for ecosystems under 50 ids" | T5 | scripts/launch-check.sh | tests/launch/launch-check.tcs-111.test.ts (49 ids, 1 missing FAILs) |
| "backfill imported 100, live stored 190, OSV ids 200, skipped 0 passes `cov-count`" | T5 | scripts/launch-check.sh | tests/launch/launch-check.tcs-111.test.ts |
| "the same fixture with live stored 150 fails and prints both numbers" | T5 | scripts/launch-check.sh | tests/launch/launch-check.tcs-111.test.ts (line has `150 of 200`) |
| "Report the gap in the PR body with the count per ecosystem and a sample of 5 missing ids each" | T6 | PR body | review reads `## Coverage gap report` |
| "say whether the incremental OSV ingest or the skip accounting causes it" | T6 | PR body | same |
| "Alpine went from under 5,300 ids ... to 10,572 ...; explain that jump" | T6 | PR body | same |
| Comment 7636639811: "drop the alert step" (negative) | none (removed) | `.github/workflows/launch-check.yml` not in the diff | `git diff --stat origin/main` does not list it |
| Comment 7636639811: "Do not read `Fortunian/board-harness-console`" (negative) | none | no CROSS-REPO-READ line | plan has none |
| Comment 7636639811: "Remove the alert-step test" (negative) | none | no alert test written | tests/launch/launch-check.tcs-111.test.ts has no alert case |

## Acceptance tests
- `tests/launch/launch-check.tcs-111.test.ts` (vitest, spawns `bash scripts/launch-check.sh` with `COVERAGE_CHECK=1` against a local fake `/v1/status` and a local fake OSV bucket, like tcs-91; asserts only cov-count lines):
  - "live stored 190 of 200 passes": status `{imported:100, skipped:0, live_stored:190, live_skipped:0, live_at:<now>}`, CSV 200 ids → `ok cov-count`, cov line has `190 of 200` and `backfill 100`.
  - "live stored 150 fails and prints both numbers": same with `live_stored:150` → `FAIL cov-count: ... npm 150 of 200`.
  - "179 of 200 fails at the default 90 percent": FAIL.
  - "live skipped is subtracted": CSV 300 ids, `live_skipped:100`, `live_stored:190` → ok, `190 of 200`.
  - "small ecosystem needs all": 49 ids, `live_stored:48` → FAIL `48 of 49`.
  - "no live figure fails": `live_stored:null` with `imported:1000` → FAIL `(no live count in /v1/status)`.
  - "stale live figure fails": `live_at` 49 h old → FAIL names `older than 48 h`; `COV_LIVE_MAX_AGE_HOURS=72` → ok.
- `tests/cron/coverage-counts.tcs-111.test.ts` (vitest-pool-workers, D1):
  - seeds backfill rows `npm` (skipped 5) and `Debian` (skipped 3); advisories + advisory_sources: npm `GHSA-a` (bare), npm `GHSA-b` (cron-written, no backfill), Debian `DSA-1` bare + `DSA-1#Debian:12/x` suffixed, one `nvd` source row on an npm advisory, one PyPI row. Fake fetch: npm CSV 10 ids with 7 `MAL-`, Debian CSV 4 ids. Runs `runCoverageCounts`: npm `live_stored` 2, `live_skipped` 7 (MAX(5,7)); Debian `live_stored` 1, `live_skipped` 3 (MAX(3,0)); `live_at` whole-second ISO.
  - CSV fetch throws for Debian: npm written, Debian columns keep their earlier values.
  - an ecosystem with no backfill row: no row created.
  - `runCron` with `29 5 * * *` writes the columns and calls no ingester of the injected registry.
  - `EXPLAIN QUERY PLAN` of `LIVE_STORED_SQL` on 2,000 seeded rows: `SEARCH` on `advisories` and `advisory_sources`, no `SCAN` of either.
  - the fake fetch throws on any URL it does not hold (0 real network calls).
- `tests/routes/status-live.tcs-111.test.ts`: `GET /v1/status` with a backfill row holding live figures → the coverage row has `live_stored`, `live_skipped`, `live_at` and the unchanged `imported`/`skipped`; a runtime row has the three as null; an OSV ecosystem with no snapshot has them null.

Regression risk: `tests/launch/*` (launch-check output), `tests/routes/status-*.test.ts`, `tests/cron/*` (cron routing), `tests/routes/internal-import.tcs-32.test.ts` and `backfill-plan.tcs-32.test.ts` (backfill table).

## QA screens
- `GET https://tocsin.sh/v1/status` after deploy and after the first 05:29Z run: each OSV coverage row has numeric `live_stored`, `live_skipped` and a `live_at` from that run.
- Manual run of the `launch-check` workflow (workflow_dispatch) after that: cov-count lines print the live figures; the result is green, or the only FAIL lines are a gap the PR body documents.
- `https://tocsin.sh/status` page renders as before (no change expected).

## Design collision check (BH-5791)

Checked 10 listed and 0 derived symbols against main 608b877a454d..608b877a454d and 1 open PRs.
- `GET /v1/status` (function, listed): PR #112 08478b2af674, (text match). Resolution: combine.
- `loadStatus` (function, listed): PR #112 08478b2af674, body or signature changed. Resolution: combine.
- `STATUS_BACKFILL_SQL` (function, listed): PR #112 08478b2af674, (text match). Resolution: combine.
- `CoverageRow` (function, listed): PR #112 08478b2af674, (text match). Resolution: combine.
- `backfill` (function, listed): PR #112 08478b2af674, (text match). Resolution: combine.

## Size
FILES: 7
LINES: 190
DIFF_KB: 30

KIND: bug
SIZE: M
