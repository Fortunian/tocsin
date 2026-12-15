# TCS-130 plan: launch-check follow-up (gap report, Alpine id jump, live skipped count, count age, bounded daily count)

Issue: Fortunian/tocsin#130. Needs #111 (CLOSED). Base: origin/main e3b59e5 (TCS-111, PR #120).

ALREADY ON MAIN? No. `git log origin/main --since=2026-12-15T02:23:54Z` is empty. The last change to
`src/cron/osv-coverage-count.ts` and `scripts/launch-check.sh` is e3b59e5 (the ticket's own premise).
No PR or branch for TCS-130 exists (`gh pr list --search TCS-130`: only #119, #112, #23, other keys; `git ls-remote --heads origin '*tcs-130*'`: empty). No open PR in the repo.

CODEGRAPH: not available on this box. Files and callers come from grep (cited per file below).

## Spec changes from comments
none (the issue has 0 comments; the body is the spec).

## Facts measured while planning (2026-12-15 ~02:45Z, from this box)
- `https://tocsin.sh/v1/status` answers 200. Every OSV coverage row has `live_stored`, `live_skipped`,
  `live_counted_at` = null: the TCS-111 count (cron `41 4 * * *`) has not run since the deploy.
  Backfill figures: Alpine imported 4,721 skipped 70; Debian 71,648/650; PyPI 14,025/12,515; NuGet 1,142/823; Pub 12/2; Hex 384/2.
- `https://osv-vulnerabilities.storage.googleapis.com/Alpine/modified_id.csv` answers 200: 12,039 ids, all `ALPINE-*`.
  Modified dates: 9,607 on 2026-12-03, 993 on 2026-11-03, 204 on 2026-11-20, the rest spread. Every
  timestamp is unique to the nanosecond, so `paginate` (src/ingest/osv.ts:92) cannot split a tie.
- `api.osv.dev` sample of 11 Alpine ids: the 12-03 ids carry `Alpine:v3.25` (some also v3.16..v3.24),
  published 2022..2026; the 11-03 ids carry only `Alpine:v3.24`, published 2026-05..07. No `withdrawn`.
  This points to OSV adding records for the new release branches v3.24 (2026-11-03) and v3.25 (2026-12-03).
  `normalizeOsv` has no release allow-list (`RELEASE_SCOPED`, src/ingest/osv.ts:222), so the ingest accepts them.
- Prod `advisory_sources` keys cannot be read from this box (no D1 credentials; the guard blocks env files),
  and no public route lists stored OSV ids. So "5 missing ids" per ecosystem cannot be produced today
  without new code. This plan adds that data to the daily count (Task 2) and to `/v1/status` (Task 4).

## Scope
1. Gap report (item 1): a PR-body section built from real reads at execute time, plus the data path that makes
   missing ids visible from now on (`live_missing`, `live_missing_sample` per ecosystem in `/v1/status`).
2. Alpine (item 2): a PR-body section with the measured evidence above, re-measured at execute time. No ingest
   change unless execute-time evidence shows missing Alpine ids (see ASSUMPTIONS A4).
3. Live skipped (item 3): `live_skipped` = prefix (MAL-) ids in today's CSV + ids that OSV marks withdrawn today,
   from a per-id check ledger. The backfill `skipped` figure is no longer read. `liveSkipped()` is removed.
4. Count age (item 4): `cov-count` fails when `live_counted_at` is older than 36 hours, with the age in the message;
   an "all ids" ecosystem (under `COV_SMALL_IDS`) does not fail for ids OSV modified after `live_counted_at`.
5. Bounded count (item 5): the stored count runs in id chunks (knob, default 1,000 ids per statement), each statement
   in `withD1Retry`; the run summary line carries `ms` and `statements` per ecosystem; the EXPLAIN test seeds
   72,000 Debian advisories with 3 source rows each.

## Design

### The per-id check ledger (new table `osv_id_checks`, migration 0038)
```
CREATE TABLE IF NOT EXISTS osv_id_checks (
  ecosystem TEXT NOT NULL,       -- the OSV ecosystem of the CSV that listed the id
  osv_id TEXT NOT NULL,          -- bare OSV id from <eco>/modified_id.csv
  outcome TEXT NOT NULL,         -- withdrawn | gap | rejected | not_found (validated in code, no CHECK list, BH-9929)
  detail TEXT,                   -- normalizeOsv reason for `rejected`; NULL otherwise
  checked_at TEXT NOT NULL,      -- ISO time of the OSV API read
  PRIMARY KEY (ecosystem, osv_id)
);
CREATE INDEX IF NOT EXISTS idx_osv_id_checks_checked_at ON osv_id_checks (checked_at);
ALTER TABLE backfill ADD COLUMN live_missing INTEGER;
ALTER TABLE backfill ADD COLUMN live_missing_sample TEXT;  -- JSON [{ "id": "...", "cause": "..." }], at most osv.coverage.missing_sample items
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('osv.coverage.chunk_ids', '1000'),
  ('osv.coverage.check_max_per_ecosystem', '40'),
  ('osv.coverage.recheck_days', '30'),
  ('osv.coverage.check_retention_days', '180'),
  ('osv.coverage.missing_sample', '5');
```
- Writer: `runOsvCoverageCount` only (after an OSV API read of an id that the chunk read found not stored).
- Readers: the chunk read of the same job (LEFT JOIN by PK), and the retention delete of the same job.
  The outcome feeds `live_skipped` and `live_missing_sample`, which `/v1/status` and `launch-check.sh` read.
- Indexes: PK `(ecosystem, osv_id)` serves the chunk LEFT JOIN and the "stored now" delete;
  `idx_osv_id_checks_checked_at` serves the retention delete `ORDER BY checked_at LIMIT`. No status-column index.
- Rows in 12 months: bounded by the OSV ids we do not store (withdrawn + rejected + gaps). Today about 2,000
  (sum of backfill `skipped` minus MAL ids), under 10,000 in 12 months. Not a 100k table.
- Retention: (a) a row whose id the chunk read finds stored is deleted in the same run (the row has no value then);
  (b) rows with `checked_at` older than `osv.coverage.check_retention_days` (default 180, settings row) are deleted,
  at most 1,000 per run (`rowid IN (SELECT rowid ... ORDER BY checked_at LIMIT 1000)`). A live missing id is
  re-checked every `recheck_days` (30) before it can age out, so (b) only removes ids OSV no longer lists.
  The run summary line reports `checks_deleted`. Documented in the migration header (the shared retention page is a sibling claim; see Sibling claims).

### The daily count (src/cron/osv-coverage-count.ts), per ecosystem, in sequence (as today)
1. One `db.batch` at the start: osv config row, backfill ecosystems, settings rows (one `SELECT key, value FROM settings WHERE key IN (...)`).
2. Stream `<eco>/modified_id.csv` through `countCsvIds(..., onId)`: prefix ids (`skip_id_prefixes`, MAL-) only count
   (`mal`); every other id goes into the current chunk; a full chunk (`chunk_ids`) is read at once and released, so at
   most one chunk of ids is held. Also keep `total`.
3. Chunk read `CHUNK_SQL` (one statement per chunk, inside `withD1Retry` with `d1RetryConfig(osv config, "osv")`):
   ```
   SELECT j.value AS id,
     (EXISTS (SELECT 1 FROM advisory_sources s CROSS JOIN advisories a ON a.id = s.advisory_id
              WHERE s.source = 'osv' AND s.source_id = j.value AND a.ecosystem = ?2)
      OR EXISTS (SELECT 1 FROM advisory_sources s CROSS JOIN advisories a ON a.id = s.advisory_id
              WHERE s.source = 'osv' AND s.source_id > j.value || '#' AND s.source_id < j.value || '$' AND a.ecosystem = ?2)) AS stored,
     c.outcome, c.detail, c.checked_at
   FROM json_each(?1) j LEFT JOIN osv_id_checks c ON c.ecosystem = ?2 AND c.osv_id = j.value
   ```
   The driving set is the chunk (<= 1,000 json_each rows); each subquery is a PK seek on `advisory_sources (source, source_id)`
   and a PK seek on `advisories (id)`. Release keys (`DSA-1#Debian:12/openssl`) and second-package keys (`GHSA-x#PyPI/foo`)
   sort between `id#` and `id$` because `#` (0x23) sorts before every id character, so the range holds only that id's keys.
4. Tally: `stored` += stored; for not stored: a fresh check row (`checked_at` within `recheck_days`) with outcome
   `withdrawn` adds to `withdrawn`; every other not-stored id is `missing` (cause = outcome, or `unchecked`).
   Ids that are stored and have a check row are collected for delete (retention (a)).
5. Check pass, after the CSV: up to `check_max_per_ecosystem` missing ids with no fresh check row, in CSV order
   (newest modified first): `getVuln` (the existing OSV seam), `normalizeOsv(v, cfg.ecosystems)`:
   `withdrawn` set -> `withdrawn`; `ok` and not withdrawn -> `gap`; `!ok` -> `rejected` (detail = reason);
   HTTP 404 -> `not_found`. Any other error: no row (retried next day), counted in `check_errors`, does not fail
   the ecosystem. Rows upsert in one batch (`INSERT ... ON CONFLICT(ecosystem, osv_id) DO UPDATE`).
   A newly withdrawn id moves from `missing` to `withdrawn`.
6. Write: `live_stored = stored`, `live_skipped = mal + withdrawn`, `live_missing = missing`,
   `live_missing_sample = JSON of the first missing_sample missing ids with cause`, `live_counted_at`. One batch for all
   ecosystems, as today. A failed ecosystem (CSV or D1 error after retries) keeps its old row and the job throws after the write, as today.
7. Retention delete (b) and (a), then one summary line:
   `{"lane":"osv-coverage","read":[...],"wrote":n,"failed":[...],"ecosystems":[{"ecosystem","ms","statements","ids","stored","skipped","missing","checked","check_errors"}],"checks_deleted":n}`.

Semantics change, stated in the code comment and docs/BACKFILL.md: `live_stored` counts the ids of today's CSV that
are stored for the ecosystem. A stored id that OSV no longer lists does not count (it is not in `want` either).

### /v1/status (src/site/data.ts, site/status.ts)
`STATUS_BACKFILL_SQL` reads `live_missing, live_missing_sample` too (same one-row-per-ecosystem read, no new statement).
Each OSV coverage row gets `live_missing` (number|null) and `live_missing_sample` (array of `{id, cause}` | null;
bad JSON -> null). Runtime rows get null for both.

### launch-check.sh cov-count
- jq tsv adds `live_counted_at` and the sample (`id cause` pairs joined by `, `).
- New env knob `COV_COUNT_MAX_AGE_HOURS` (default 36), validated with the other knobs (line 78 loop).
- Age: if `now - live_counted_at > max`, add `"<eco> (live count is <h> hours old, counted <ts>; max 36)"` to `short` and `continue`.
  Unparseable `live_counted_at` -> same FAIL with "no valid live count time".
- Small path (`osv < COV_SMALL_IDS`): `newer` = the CSV ids whose modified time is after `live_counted_at`
  (compared as epoch seconds; the CSV time and `live_counted_at` are both ISO 8601 UTC); pass when `have >= want - newer` (floor 0);
  the info line gets `, <newer> newer than the count` when newer > 0.
- When a sample exists, print one more line `cov-count: <eco> missing sample: <id> (<cause>), ...`. Existing line formats stay byte-identical.

## Files to touch
- `migrations/0038_osv_id_checks.sql` (new): table, index, 2 backfill columns, 5 settings rows; header names writer, readers, indexes, retention, EXPLAIN proof.
- `src/cron/osv-coverage-count.ts`: chunked count, check pass, retention, summary; remove `liveSkipped`, `LIVE_STORED_SQL`.
- `src/ingest/osv-client.ts`: `countCsvIds` gets an optional `onId(id: string, skipped: boolean) => void | Promise<void>` callback (awaited per id; existing callers unaffected).
- `src/site/data.ts`: 2 more columns in `STATUS_BACKFILL_SQL`, 2 more fields per coverage row.
- `site/status.ts`: `CoverageRow` gets `live_missing`, `live_missing_sample`.
- `scripts/launch-check.sh`: age check, small-path newer-id allowance, missing-sample line, header comment.
- `docs/BACKFILL.md`: the `live_stored`/`live_skipped` sentences (lines 91, 107, 110) match the new code.
- `tests/cron/osv-coverage-count.tcs-130.test.ts` (new).
- `tests/launch/launch-check.tcs-130.test.ts` (new).
- `tests/cron/osv-coverage-count.tcs-111.test.ts` (changed, see Tests that must change).
- `tests/launch/launch-check.tcs-111.test.ts` (changed).
- `tests/launch/launch-check.tcs-91.test.ts` (changed).
- `tests/routes/status-coverage.tcs-32.test.ts` (changed).
- `tests/worker/migrations.tcs-1.test.ts` (changed).

Grep evidence for callers (no codegraph): `runOsvCoverageCount` is called only by the daily cron dispatcher (the `41 4 * * *` handler, signature unchanged);
`countCsvIds` only by `src/cron/osv-coverage-count.ts` and its tcs-111 test; `liveSkipped`/`LIVE_STORED_SQL` only by the
job and the tcs-111 test; `STATUS_BACKFILL_SQL` only by `loadStatus` (src/site/data.ts); `CoverageRow` by site/status.ts
and src/site/data.ts.

## Tests that must change
- `tests/cron/osv-coverage-count.tcs-111.test.ts`: the premise "live_skipped = MAL ids + withdrawn part of backfill skipped" (item 3) and "the stored count is one LIVE_STORED_SQL statement" (item 5) change. Remove the `liveSkipped` unit case and the 2,000-row `LIVE_STORED_SQL` EXPLAIN case (replaced in the tcs-130 file); the Pub case gets its 2 withdrawn ids from the OSV fake (`withdrawn` set) instead of the backfill figure; `config()` sets `api_base: FAKE_API_BASE` so the check pass stays on the fake; the npm expectation `live_skipped: 223` becomes 3 (MAL only, no withdrawn in the fake).
- `tests/launch/launch-check.tcs-111.test.ts`: the premise "any `live_counted_at` age passes" changes (item 4). The seed writes `live_counted_at` = now minus 1 hour instead of `2026-12-12T04:41:00Z`.
- `tests/launch/launch-check.tcs-91.test.ts`: same premise (item 4); same seed change for `live_counted_at`.
- `tests/routes/status-coverage.tcs-32.test.ts`: the premise "a coverage row has exactly these 8 fields" changes; the `toEqual` rows add `live_missing: null, live_missing_sample: null`.
- `tests/worker/migrations.tcs-1.test.ts`: the premise "migrations are 0001..0036" changes; the list adds `0038_osv_id_checks.sql` and the test name changes accordingly.

## Tasks

### T1. Migration 0038
Create `migrations/0038_osv_id_checks.sql` as in Design. Header: writer, readers, index per query, retention rule with its settings rows, the 12-month row bound.
VALIDATE: `npm run migrate:local && npx vitest run tests/worker/migrations.tcs-1.test.ts`
SATISFIES: item 3 "Make the skipped count a live count of what is skipped today (withdrawn and MAL)"; iron rule 2 (indexes + retention), rule 5 (limits are DB rows).

### T2. Chunked count with check pass
Rewrite `runOsvCoverageCount` per Design steps 1-7; add `onId` to `countCsvIds`. Export `CHUNK_SQL`, `CHECK_UPSERT_SQL`, `CHECK_RETENTION_SQL`, `CHECK_DELETE_STORED_SQL` for the EXPLAIN tests. Code fallbacks for the 5 knobs carry a comment naming their settings row.
VALIDATE: `npx vitest run tests/cron/osv-coverage-count.tcs-130.test.ts tests/cron/osv-coverage-count.tcs-111.test.ts`
SATISFIES: item 5 "count in id ranges with `withD1Retry`, and record the duration per ecosystem in the run summary"; item 3 "a withdrawn id and a MAL id are in the live skipped count; a backfill skipped figure larger than today's count does not raise it".

### T3. Production-volume EXPLAIN test
In `tests/cron/osv-coverage-count.tcs-130.test.ts`: seed 72,000 Debian advisories, each with 3 `advisory_sources` rows (bare id + 2 release keys), with `INSERT ... SELECT` over a recursive CTE (3 statements, no per-row loop), plus 1,000 npm advisories. Feed a 72,000-id Debian CSV through the fake. Assert: chunk statements = ceil(72000 / chunk_ids) (spy on `env.DB.prepare` filtered by `CHUNK_SQL`); `live_stored` = 72,000; EXPLAIN QUERY PLAN of `CHUNK_SQL`, before and after `ANALYZE`, has a `SEARCH s USING (COVERING )?INDEX sqlite_autoindex_advisory_sources_1 (source=? AND source_id=?)`, a range search `(source=? AND source_id>? AND source_id<?)`, `SEARCH a USING INDEX sqlite_autoindex_advisories_1 (id=?)` (or the PK name the plan prints), `SEARCH c USING INDEX sqlite_autoindex_osv_id_checks_1`, and no `SCAN` line other than the `json_each` virtual table. Same EXPLAIN checks for `CHECK_RETENTION_SQL` (uses `idx_osv_id_checks_checked_at`).
VALIDATE: `npx vitest run tests/cron/osv-coverage-count.tcs-130.test.ts -t "72,000"`
SATISFIES: item 5 "Seed at production volume for the largest ecosystem (Debian, about 72K advisories with several source rows each)" and "each statement's plan names an index".

### T4. /v1/status fields
Add the 2 columns to `STATUS_BACKFILL_SQL` and the 2 fields to `CoverageRow` and the row builder in `loadStatus`.
VALIDATE: `npx vitest run tests/routes/status-coverage.tcs-32.test.ts tests/routes/status-live.tcs-111.test.ts tests/cron/osv-coverage-count.tcs-130.test.ts -t "status"`
SATISFIES: item 1 "For each ecosystem under 90 percent, state stored, skipped and OSV totals, give 5 missing ids, and name the cause".

### T5. launch-check age and small-ecosystem rule
Edit `cov-count` in `scripts/launch-check.sh` per Design; document `COV_COUNT_MAX_AGE_HOURS` in the header.
VALIDATE: `npx vitest run tests/launch/launch-check.tcs-130.test.ts tests/launch/launch-check.tcs-111.test.ts tests/launch/launch-check.tcs-91.test.ts`
SATISFIES: item 4 "Fail with a clear message when the live count is older than 36 hours, and do not fail an 'all ids' ecosystem (under 50 ids, for example Pub) for an id that OSV added after the last count".

### T6. Docs agree with the code
Rewrite the `live_stored`/`live_skipped` sentences in `docs/BACKFILL.md` and the job's header comment: skipped = MAL ids in today's CSV + ids OSV marks withdrawn (checked per id, ledger `osv_id_checks`); missing ids have a cause.
VALIDATE: `grep -n "withdrawn part of the backfill\|backfill left out" docs/BACKFILL.md src/cron/osv-coverage-count.ts` prints nothing.
SATISFIES: item 3 "make the PR text and the code agree".

### T7. Gap report and Alpine evidence in the PR body (execute time, reads only)
1. Run `curl -sS https://tocsin.sh/v1/status` and, for each OSV ecosystem, `curl -sS <OSV_BASE>/<eco>/modified_id.csv | wc -l`.
2. Run `COVERAGE_CHECK=1 TOCSIN_CLI=true bash scripts/launch-check.sh` (main's script, prod, read-only) and copy every `cov-count` line.
3. Write `## Coverage gap report`: a table per ecosystem: OSV ids, backfill imported/skipped, live stored/skipped and `live_counted_at` (or "null: no count yet").
   For each ecosystem under 90 percent: the cause, from data only. Missing ids: the prod deploy of this PR adds `live_missing_sample`; before it, no route lists stored ids, so the section says "not readable before deploy" and gives no ids. If a host does not answer, say so and stop the section. No guessed figure.
4. Write `## Alpine id jump`: the CSV date histogram (re-measured), an OSV API sample of 10 ids (id, published, modified, ecosystems, withdrawn), and the conclusion the data supports. If live counts exist and Alpine `live_stored` is under 90 percent of `want`, state it and file nothing in code (see A4).
VALIDATE: `gh pr view <n> -R Fortunian/tocsin --json body -q .body | grep -c "^## Coverage gap report\|^## Alpine id jump"` prints 2.
SATISFIES: item 1 "Write it in the PR body. If this build cannot reach those hosts, say so and stop; do not guess." and item 2 "Explain why its OSV id count went from under 5,300 ... to 11,969".

## Verify (run, not edited)
- `npm run typecheck`
- `npm test`
- `npm run migrate:local`
- `bash scripts/launch-check.sh` against prod with `COVERAGE_CHECK=1 TOCSIN_CLI=true` (reads only, T7)

## Entry points
no user-facing entry point (a cron job, a status JSON field and an operator script; `/v1/status` gains 2 additive fields).

## Tables looked at
- `advisory_sources`: holds keys of stored advisories only, `advisory_id` NOT NULL; a not-stored id has no advisory. Does not fit.
- `backfill`: one row per ecosystem (aggregates); per-id outcomes do not fit a row per ecosystem.
- `python_runtime_records`: a per-record ledger, but keyed by `psf_id` for one source with a state CHECK list of that lane. Does not fit.
- `node_runtime_posts`, `match_cursors`, `deliveries`, `send_counters`, `action_reports`: other facts (posts, cursors, deliveries, counters).
- `settings`: knobs only (used for the 5 new rows).
New table `osv_id_checks` goes in `migrations/0038_osv_id_checks.sql` (the repo keeps one file per migration, no area schema files).

## Changed symbols
- function `runOsvCoverageCount`: chunked count, OSV check pass, retention, new summary fields. callers: left alone: the daily cron dispatcher keeps the same call (signature unchanged).
- function `liveSkipped`: removed.
- format `LIVE_STORED_SQL`: removed; replaced by `CHUNK_SQL`.
- function `countCsvIds`: optional 5th parameter `onId`. callers: left alone: none other than the job.
- format `backfill` row: 2 new columns `live_missing`, `live_missing_sample`.
- format `osv_id_checks` table: new.
- route `GET /v1/status`: coverage rows add `live_missing`, `live_missing_sample`.
- verb `launch-check.sh cov-count`: stale-count FAIL, newer-id allowance on the small path, missing-sample line, knob `COV_COUNT_MAX_AGE_HOURS`.

## Sibling claims (not touched)
Sibling TCS-126 claims `docs/RETENTION.md`, `docs/API.md`, `site/docs.generated.ts` and `src/cron/run.ts` (among others).
- `docs/API.md` line 91 describes `live_skipped` as "plus the withdrawn ids the backfill left out". This plan does not edit it; the PR body quotes the sentence and the new text for a doc follow-up after TCS-126 merges. Same for the `osv_id_checks` paragraph that belongs in `docs/RETENTION.md` (the retention rule is in the migration header).
- `src/cron/run.ts` is not edited.

## Shared files
- `src/site/data.ts` (conflict hotspot #1): 2 column names and 2 fields; no other place carries the status row.
- `tests/worker/migrations.tcs-1.test.ts` (hotspot #4): the migration list is pinned there; one name added in sorted place.
- `docs/BACKFILL.md` (hot file): the change rewrites 3 existing sentences (lines 91, 107, 110) that describe `live_stored`/`live_skipped`; a new file cannot correct text that is already in the page, and the docs/ folder has no per-change folder for this page.
- `migrations/0038_*`: 0037 is taken by sibling TCS-126 (`0037_email_delivery.sql`); if TCS-126 has not merged, the list in the migrations test gets 0038 after 0036 and the later merge adds 0037 in its sorted place.

## ASSUMPTIONS
- A1 "count in id ranges": read as chunks of the CSV id list (sorted as OSV lists them), not ranges of `advisories.id`. One OSV id has several advisory rows, so ranges of `advisories.id` would double count across ranges. Other reading: keyset ranges over `advisory_sources.source_id`; same bound, harder to keep per-ecosystem.
- A2 `live_stored` counts the ids of today's CSV that are stored. Other reading: all stored OSV ids including ids OSV removed; that can exceed `want` and hides nothing useful.
- A3 "skipped today (withdrawn and MAL)": withdrawn is known per id from the OSV API, cached in `osv_id_checks`, at most 40 reads per ecosystem per day (knob). Until the backlog is read (Debian about 650 ids, about 17 days), unread ids show as `missing` with cause `unchecked`, never as skipped. A `rejected` record (no affected package in a listed ecosystem) is missing with that cause, not skipped (the ticket names only withdrawn and MAL). Other reading: count `rejected` as skipped; one-line change in the tally.
- A4 Alpine: the data reads as OSV adding records for the release branches v3.24 and v3.25; the ingest accepts every Alpine release and the cursor cannot drop ties. No ingest change is planned. If execute-time data shows Alpine ids missing, the PR body names them and their cause, and the code fix is a follow-up, because the cause is not known now (a guessed fix is what the ticket forbids).
- A5 The check pass does not ingest a `gap` record; the count job only reads and records. Other reading: send gaps through `writeRecords`; that turns a count into a repair lane.
- A6 `COV_COUNT_MAX_AGE_HOURS` is an env knob with default 36, like `MAX_AGE_HOURS` in the same script (an operator script has no DB).
- A7 The shared API and retention doc pages are not edited because a live sibling build claims them (see Sibling claims).

```pr-body-requires
## Coverage gap report <- T7, ticket item 1
## Alpine id jump <- T7, ticket item 2
## ASSUMPTIONS <- plan
TEST-CHANGE: <- Tests that must change (5 lines)
```

## Reproduction
REPRO: `npx vitest run tests/launch/launch-check.tcs-130.test.ts tests/cron/osv-coverage-count.tcs-130.test.ts`
OBSERVED: on main, `cov-count` passes with a `live_counted_at` 72 hours old; a PyPI-shaped seed (backfill skipped 12,515, 12,182 MAL ids in the CSV, 0 withdrawn ids on OSV) writes `live_skipped` 12,515; the count is one statement per ecosystem with no `withD1Retry` and no per-ecosystem `ms` in the summary; `live_missing_sample` does not exist.
EXPECTED: the stale count FAILs with "72 hours old"; `live_skipped` is 12,182; the count runs ceil(ids/chunk) statements; the summary names `ms` per ecosystem.
ROOT CAUSE: src/cron/osv-coverage-count.ts:28 (`liveSkipped` adds the backfill excess over today's MAL count) and src/cron/osv-coverage-count.ts:65 (one unbounded `LIVE_STORED_SQL` per ecosystem, no retry); scripts/launch-check.sh:240-242 (the jq tsv never reads `live_counted_at`) and scripts/launch-check.sh:259-261 (the small path compares with the whole current CSV).
BLAST RADIUS: the daily cron dispatcher (cron `41 4 * * *` runs the job beside 4 retention jobs in `Promise.allSettled`); `loadStatus` (src/site/data.ts) -> `GET /v1/status` and `/status`; `scripts/launch-check.sh` -> the nightly launch-check workflow; tests tcs-111 (cron, launch, status-live), tcs-91, tcs-32.

## System invariants
(a) Cross-run state: `osv_id_checks` (natural key PK `(ecosystem, osv_id)`) is the dedup ledger for OSV API reads; `backfill` row per ecosystem holds the counts (overwritten in place). Nothing is pruned against a capped query: retention (a) deletes only ids the run read as stored; (b) deletes by age only.
(b) Side effects: OSV API read success -> one upserted row (withdrawn/gap/rejected/not_found). 404 -> `not_found` row (terminal until recheck). Any other failure -> no row, `check_errors` += 1, id stays `unchecked` in the sample. The backfill row is written only after the CSV stream and every chunk read of that ecosystem succeed; check-row writes happen before the backfill write, so a crash between them costs one recount, never a wrong `live_skipped`.
(c) Negative list for the withdrawn classifier (an id must NOT count as skipped): a record with `withdrawn: ""`; with `withdrawn` absent but summary "Withdrawn ..."; a 404; a 5xx; a `rejected` record (no affected package in a listed ecosystem); a withdrawn check row in ANOTHER ecosystem for the same id; a withdrawn check row older than `recheck_days` (it is re-read first); a backfill `skipped` figure. Each is a case in the tcs-130 cron test.
(d) Neighbors: the */10 OSV ingest (same tables, reads by PK; the count runs in sequence, one chunk statement at a time, as TCS-110 needs); D1 limits: about 130 chunk statements + 12 check batches + 3 for a full run, under the 1,000 queries per invocation; subrequests: 12 CSV reads + at most 12 x 40 = 480 OSV API reads; the 4 retention jobs of the same cron (no shared table); the nightly launch-check workflow (reads `/v1/status`). Sibling TCS-126 edits the cron dispatcher; this plan does not (signature unchanged).

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| item 1 "For each ecosystem under 90 percent, state stored, skipped and OSV totals, give 5 missing ids, and name the cause" | T2, T4, T7 | src/cron/osv-coverage-count.ts, src/site/data.ts, PR body | tcs-130 cron "missing sample: 5 ids with cause, shown in /v1/status" |
| item 1 "If this build cannot reach those hosts, say so and stop; do not guess" | T7 | PR body | VALIDATE grep in T7; section states null counts / not-readable ids as facts |
| item 2 "Explain why its OSV id count went from under 5,300 ... to 11,969 ... If ids are missing in production, fix the ingest path" | T7 | PR body | T7 VALIDATE; no code change unless evidence (A4) |
| item 3 "a withdrawn id and a MAL id are in the live skipped count" | T2 | src/cron/osv-coverage-count.ts | tcs-130 cron "withdrawn + MAL in live_skipped" |
| item 3 "a backfill skipped figure larger than today's count does not raise it" (negative) | T2 (removes `liveSkipped`) | src/cron/osv-coverage-count.ts | tcs-130 cron "backfill skipped 12,515 with 12,182 MAL -> live_skipped 12,182" |
| item 3 "make the PR text and the code agree" | T6 | docs/BACKFILL.md, job comment | T6 grep |
| item 4 "Fail with a clear message when the live count is older than 36 hours" | T5 | scripts/launch-check.sh | tcs-130 launch "37 hours old FAILs with the age" |
| item 4 "do not fail an 'all ids' ecosystem (under 50 ids ...) for an id that OSV added after the last count" | T5 | scripts/launch-check.sh | tcs-130 launch "Pub, 1 id newer than live_counted_at, passes" |
| item 5 "Seed at production volume for the largest ecosystem (Debian, about 72K advisories with several source rows each)" | T3 | tests | tcs-130 cron "72,000 Debian advisories" |
| item 5 "count in id ranges with withD1Retry" | T2 | src/cron/osv-coverage-count.ts | tcs-130 cron "chunks = ceil(ids/chunk_ids)", "overload on one chunk is retried" |
| item 5 "record the duration per ecosystem in the run summary" | T2 | src/cron/osv-coverage-count.ts | tcs-130 cron "summary has ms per ecosystem" |
| acceptance "each statement's plan names an index" | T3 | tests | tcs-130 cron EXPLAIN cases |
| acceptance "After deploy: the nightly launch-check run is green, or each remaining FAIL line names an ecosystem whose gap the PR body documents" | T5, T7 | PR body | not runnable before deploy: [NOTE] post-deploy check |

## Acceptance tests
`tests/cron/osv-coverage-count.tcs-130.test.ts` (vitest pool-workers; OSV via `tests/ingest/osv-fake.ts`, 0 network calls; synthetic ids `tcs130-*`):
1. "withdrawn + MAL in live_skipped": CSV npm = 2 stored GHSA, 1 MAL, 1 not-stored GHSA whose fake record has `withdrawn` set -> `live_skipped` 2, `live_missing` 0, one `osv_id_checks` row outcome `withdrawn`.
2. "backfill skipped larger does not raise it": backfill skipped 12,515, CSV with 12,182 MAL ids (generated) and 0 withdrawn -> `live_skipped` 12,182.
3. Negative list (Invariant c): `withdrawn: ""`, summary-only "Withdrawn", 404, 503, rejected record, withdrawn row in another ecosystem, stale withdrawn row (re-read; fake now not withdrawn -> gap) -> none adds to `live_skipped`; 404 -> `not_found` row; 503 -> no row, `check_errors` 1.
4. Dedup before spend: a second run on the same day makes 0 OSV API calls for checked ids (fetch spy); after `recheck_days` it re-reads.
5. Cap: 60 unchecked missing ids, `check_max_per_ecosystem` 40 -> 40 API calls; sample causes show `unchecked` for the rest.
6. "missing sample": 7 missing ids -> `live_missing` 7, `live_missing_sample` has 5 items `{id, cause}`; `GET /v1/status` coverage row shows the same.
7. "chunks": 2,500 ids with `osv.coverage.chunk_ids` = 1000 -> 3 chunk statements; summary line JSON has `ecosystems[0].ms` (number) and `statements` 3.
8. "overload retried": `prepare` wrapper throws "D1 DB is overloaded" once on chunk 2 -> count still correct, retry sleep stubbed.
9. "72,000 Debian advisories" (T3) incl. EXPLAIN before/after ANALYZE.
10. Retention: a check row for an id now stored is deleted; a row with `checked_at` 181 days old for an id not in the CSV is deleted; a 10-day-old row stays.
11. Release keys: an id stored only as `X#Debian:12/c` counts as stored; an id `X-1` is not counted by `X`'s range.

`tests/launch/launch-check.tcs-130.test.ts` (real worker in Miniflare via `local-worker.tcs-14`, local OSV http fake, as tcs-111):
1. `live_counted_at` 37 hours old -> `FAIL cov-count:` line contains `npm (live count is 37 hours old`; exit 1.
2. `live_counted_at` 35 hours old, 190 of 200 -> `ok cov-count`.
3. Pub-like: 14 ids in CSV, 1 of them modified after `live_counted_at`, `live_stored` 12, `live_skipped` 1 -> passes, line shows `1 newer than the count`.
4. Same Pub fixture with the newer id modified BEFORE `live_counted_at` -> FAILs (near miss).
5. Missing sample present -> a `cov-count: npm missing sample: GHSA-... (gap)` line; the existing summary line is unchanged.
6. `COV_COUNT_MAX_AGE_HOURS=abc` -> the knob error the other knobs give.

Suites at regression risk: tests/cron/osv-coverage-count.tcs-111, tests/launch/launch-check.tcs-111 / tcs-91 / tcs-14, tests/routes/status-coverage.tcs-32, tests/routes/status-live.tcs-111, tests/worker/migrations.tcs-1, tests/cron/run.tcs-2, tests/ingest/osv-* (countCsvIds signature).

## QA screens
- `GET https://tocsin.sh/v1/status` (after deploy and the next 04:41Z count): each OSV coverage row has `live_missing` and `live_missing_sample`.
- `https://tocsin.sh/status`: renders as before (no layout change).
No browser flow changes.

## Design collision check (BH-5791)

Checked 8 listed and 0 derived symbols against main e3b59e5f04c4..e3b59e5f04c4 and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 6
LINES: 330
DIFF_KB: 70
KIND: bug
SIZE: L
