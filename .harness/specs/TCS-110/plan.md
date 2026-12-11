# TCS-110 plan: KEV source, D1 overload on ingest, stale since 2026-12-03

Ticket: Fortunian/tocsin#110 (created 2026-12-11T20:46:48Z). Thread: 0 comments. The body is the spec.
Already on main? `git log origin/main --since=2026-12-11T20:46:48Z` is empty, and the last commits on `src/ingest/kev.ts` are bbd4612 (TCS-7) and f1b4f68 (TCS-11). Nothing of this ticket is on main.
CodeGraph: not available on this box. The file set comes from grep and reads (callers listed under Regression risk).

## Spec changes from comments
none

## Findings (read from code and from the live `GET https://tocsin.sh/v1/status` at 2026-12-11 ~22:05Z)

- `src/ingest/kev.ts:73` probes the WHOLE catalog every run: 1,825 CVEs in 21 `SELECT ... WHERE cve_primary IN (90 binds) AND exploited = 0` statements, every 10 minutes (`*/10` cron). Nothing compares the catalog with an earlier run. Writes go out in one `db.batch()` per 90-CVE chunk with no size bound and no retry.
- `runIngesters` (`src/ingest/registry.ts`) runs sources in `ORDER BY id`: bun-runtime, deno-runtime, epss, kev, node-eol, ... `epss` runs directly before `kev` and writes up to 20 x 500 doc_json updates per run. So kev's 21 reads start inside the D1 window that epss already spent.
- Cause of "no kev run for 3 days": live status shows `php-runtime.last_run_at = 2026-12-11T21:51:01Z` and `python-runtime.last_run_at = 21:51:02Z`. Both run AFTER kev in the same sequential loop. So the 21:51 tick passed kev, but `kev.last_run_at` stayed at 2026-12-08T13:31:13Z. The only path in `runIngesters` where a source runs and its `last_run_at` does not move is `src/ingest/registry.ts:92-94`: the `MARK_OK`/`MARK_FAILED` write throws and is only logged as `status_write_failed`. That write runs right after kev's own statements, inside the same overloaded 10 s window. So kev was scheduled and ran on every tick; its status row was not written. Fix: retry the status write on a D1 overload (task T3), and stop kev from spending the window (T2).

## ASSUMPTIONS

- A1. "Compare the downloaded catalog with what is stored": the stored catalog is ONE KV value in the existing `CURSORS` namespace (key `kev:entries`), not a new D1 table. Why: no migration and no new table (a new table needs a migration number and an edit to `tests/worker/migrations.tcs-1.test.ts`, which pins the migration list; the live sibling TCS-109 claims that test and migration 0034, so a D1 table defers this build). KV is where this repo keeps ingest state (`cursor:nvd`, `epss:state`). The value holds each entry's raw KEV object (data independence: our own copy of what we read). Other reading: a `kev_entries` D1 table with a PK on `cve_id`; I would have added migration 0035 with its index and a retention note.
- A2. "Write only new or changed entries": an entry is new when its CVE is not in the snapshot, and changed when `canonicalJson(entry)` differs from the stored copy. Both go through the advisory match and flag step. Removed entries leave the snapshot; `exploited` is never set back to false (existing rule in kev.ts).
- A3. Flagging advisories that are ingested LATER for a CVE already in the snapshot (today's behavior, because today every run re-probes all CVEs) moves to a bounded sweep over the feed cursor (`idx_advisories_cursor`), with a watermark in KV key `kev:sweep`. Without it the diff would regress the exploited flag for new advisories of old KEV CVEs. Other reading: drop the sweep; I rejected it as wrong-data.
- A4. Retry classifies narrowly: only an error whose message contains `D1 DB is overloaded` is retried (D10). Every other error rethrows at once. Backoff is exponential from a base, no jitter, so tests are deterministic.
- A5. The knobs are keys of `sources.config_json` for each source, read through `posIntConfig` with a documented code fallback (the same pattern as the existing `max_updates_per_run`). No migration seeds them; the knob read exists, and `{}` uses the fallbacks. Other reading: seed the values with a migration (blocked by A1's reason).
- A6. `docs/RETENTION.md` documents the KV keys, but the sibling TCS-109 claims it. The retention note for `kev:entries` and `kev:sweep` goes into the header of `src/ingest/kev.ts` and the PR body. A follow-up edit of docs/RETENTION.md is a one-line change after TCS-109 merges.
- A7. The cause in Findings is deduced from live status timestamps and the code path. This box has no Cloudflare token for Workers logs, so `status_write_failed` log lines were not read. The PR body states the evidence and says that the logs were not checked.

## Files to touch

- `src/ingest/d1-retry.ts` (new)
- `src/ingest/kev.ts`
- `src/ingest/registry.ts`
- `tests/ingest/kev.tcs-110.test.ts` (new)
- `tests/cron/status-write.tcs-110.test.ts` (new)

## Verify (run, not edited)

- `npm run typecheck`
- `npx vitest run tests/ingest/kev.tcs-7.test.ts tests/queue/enqueue.tcs-11.test.ts tests/queue/enqueue-catchup.tcs-82.test.ts tests/cron/run.tcs-2.test.ts tests/routes/status-ledger.tcs-50.test.ts`
- `npm test`

## Sibling claims (not touched)

TCS-109 claims docs/BACKFILL.md, docs/RETENTION.md, migrations/0034_node_preannounce_repair.sql, src/check/coverage.ts, src/check/run.ts, the node-runtime ingest files and fixtures, tests/routes/coverage-hold.tcs-109.test.ts, tests/worker/migrations.tcs-1.test.ts and src/site/data.ts. This plan edits none of them (A1, A6).

## Tasks

### T1. D1 overload retry helper (`src/ingest/d1-retry.ts`, new)
- `export function isD1Overload(err: unknown): boolean` — true only when `err instanceof Error` and `err.message` contains `D1 DB is overloaded`.
- `export interface D1RetryOptions { attempts: number; baseMs: number; sleep?: (ms: number) => Promise<void> }`.
- `export async function withD1Retry<T>(fn: () => Promise<T>, opts: D1RetryOptions): Promise<T>` — call `fn`; on an overload error wait `baseMs * 2^(n-1)` and try again, up to `attempts` calls in total; then rethrow the last error. Any other error rethrows at once.
- `export function d1RetryConfig(raw, source): { attempts, baseMs }` — reads `d1_retry_attempts` (fallback 5) and `d1_retry_base_ms` (fallback 1000) with `posIntConfig`. Comment names the config keys as the knobs. Defaults: 1+2+4+8 = 15 s of waits, longer than the 10 s D1 window.
VALIDATE: `npx vitest run tests/ingest/kev.tcs-110.test.ts -t "retry"` passes, and `npm run typecheck` exits 0.
SATISFIES: "A D1 overload error on one chunk is retried with backoff inside the run."

### T2. KEV diff against the stored catalog, bounded batches, sweep (`src/ingest/kev.ts`)
Flow of `run`:
1. Fetch and parse the feed as today (`KevHttpError`, `KevFormatError` unchanged). New `kevEntries(body)`: map CVE -> raw entry object for well-formed ids (same filter as `kevCves`, which stays exported and unchanged).
2. Read KV `kev:entries` (`{ v: 1, entries: Record<cve, entry> }`; absent or unparseable = empty snapshot, so everything is new) and KV `kev:sweep` (`{ after: number }`).
3. If `kev:sweep` is absent, read `SELECT MAX(cursor) AS m FROM advisories` BEFORE step 4 and use it as the watermark (the first run's diff covers every existing advisory, so the sweep starts after them).
4. `todo` = CVEs that are new or changed (A2), sorted. Unchanged CVEs make no D1 statement.
5. For each chunk of 90 todo CVEs: run `KEV_SQL.match` (unchanged SQL) through `withD1Retry`. Build the update statements as today. Send them in `db.batch()` calls of at most `batch_size` statements (knob `batch_size`, fallback 50), each through `withD1Retry`. A CVE is "done" only when all its unflagged rows were written. The existing `max_updates_per_run` cap stays: when it is hit, the remaining CVEs are not done and count as `deferred`.
6. Sweep: `hi = min(after + sweep_window, maxCursor)` (knob `sweep_window`, fallback 2000; `maxCursor` from `SELECT MAX(cursor)`, one index seek). `KEV_SQL.sweep`: `SELECT id, cve_primary FROM advisories WHERE cursor > ? AND cursor <= ? AND exploited = 0 AND cve_primary IS NOT NULL ORDER BY cursor`. Keep rows whose `cve_primary` is in the current catalog; read their `doc_json` with `KEV_SQL.byIds` (`SELECT id, cve_primary, doc_json FROM advisories WHERE id IN (...) AND exploited = 0`, chunks of 90) and flag them with the same bounded batches. Move the watermark to `hi` only when every matched row was written (cap not hit). `incomplete` when anything is deferred or `hi < maxCursor`.
7. KV writes in a `finally`: put `kev:entries` with the previous unchanged entries plus the done todo entries (entries not done keep their OLD stored copy or stay absent, so the next run tries them again), only when it differs from what was read. Put `kev:sweep` only when the watermark moved. A KV put failure inside `finally` is logged and never hides the run's own error.
8. Result: `upserted` = rows changed, `fetched: 1`, new `summary` line `new=<n> changed=<n> unchanged=<n> swept=<n>` (counts measured, D12).
Header comment: the KV keys, their format, that they are overwritten in place (bounded by the catalog size, about 1,800 entries plus about 200 a year, one value), no delete job (retention rule, A6), and the knob list.
VALIDATE: `npx vitest run tests/ingest/kev.tcs-110.test.ts` passes, and `npx vitest run tests/ingest/kev.tcs-7.test.ts tests/queue/enqueue.tcs-11.test.ts tests/queue/enqueue-catchup.tcs-82.test.ts` stays green.
SATISFIES: "Compare the downloaded catalog with what is stored and write only new or changed entries, in bounded batches (D1 batch() with a fixed chunk size), so a normal run writes tens of rows, not ~1,800." and "The propagation of the exploited flag to stored advisories uses the same bounded batches."

### T3. Status write survives a D1 overload (`src/ingest/registry.ts`)
- Wrap the `MARK_OK` and `MARK_FAILED` writes in `withD1Retry`, with `d1RetryConfig` read from the row's parsed config (fallbacks when `config_json` does not parse). On final failure the existing `status_write_failed` log line stays, and the loop goes to the next source as today.
- No change to the source order, the schedule or `ENABLED_SOURCES_SQL`.
VALIDATE: `npx vitest run tests/cron/status-write.tcs-110.test.ts tests/cron/run.tcs-2.test.ts` passes.
SATISFIES: "Find out why kev had no run for 3 days after 2026-12-08 (other sources ran) and fix that cause. State the cause in the PR body." and "A run that still fails records last_error and the next scheduled run tries again. Nothing may stop the source from being scheduled."

### T4. Tests (`tests/ingest/kev.tcs-110.test.ts`, `tests/cron/status-write.tcs-110.test.ts`)
Every test uses the existing `createKevFake` (0 network calls; the `refused` fetch spy from kev.tcs-7 is copied), unique CVE ids, and a `beforeEach` that deletes KV `kev:entries` and `kev:sweep`, so no test depends on order. A D1 proxy wraps `env.DB` (`prepare` and `batch` forwarded, with counters and an error injector that throws `new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.")`). Config passes `d1_retry_base_ms: 1` so no test waits.
VALIDATE: `npx vitest run tests/ingest/kev.tcs-110.test.ts tests/cron/status-write.tcs-110.test.ts` passes; each case was seen red once by reverting its src change (D1 mutation check).
SATISFIES: the ticket's "Acceptance tests" list.

### T5. PR body
Cause statement from Findings, with the live status timestamps quoted; `[NOTE] not verified here: Workers logs (no Cloudflare token)`; the post-deploy checks from the ticket as owed (not run). The ASSUMPTIONS section copied verbatim.
VALIDATE: `gh pr view --json body -q .body | grep -c "status_write_failed"` returns 1 or more.
SATISFIES: "State the cause in the PR body."

```pr-body-requires
## Cause of the 3-day gap <- T3, ticket Scope line 3
## ASSUMPTIONS <- plan contract
```

## Changed symbols

- function `run` (kev ingester, `src/ingest/kev.ts`): diffs the catalog against KV `kev:entries`, writes in bounded batches with retry, adds the cursor sweep. Callers: `defaultRegistry` via `runIngesters`, and tests kev.tcs-7, enqueue.tcs-11, enqueue-catchup.tcs-82 (left alone: the result shape is unchanged).
- format `KV kev:entries`: new, `{ v: 1, entries: { [cve]: <raw KEV entry> } }`. Writer and reader: `src/ingest/kev.ts` only.
- format `KV kev:sweep`: new, `{ after: <cursor> }`. Writer and reader: `src/ingest/kev.ts` only.
- function `KEV_SQL.sweep`, `KEV_SQL.byIds`, `KEV_SQL.maxCursor`: new statements. `KEV_SQL.match` and `KEV_SQL.update` unchanged.
- function `kevEntries`: new export next to `kevCves` (unchanged).
- function `withD1Retry`, `isD1Overload`, `d1RetryConfig`: new (`src/ingest/d1-retry.ts`).
- function `runIngesters`: status writes retried on D1 overload. Callers: `runCron` (`src/cron/run.ts`), `tests/cron/run.tcs-2.test.ts` (left alone: behavior on success is unchanged).

## Tests that must change

None. kev.tcs-7 cases keep passing under the diff: each test seeds new CVEs, so they are "new"; the Log4Shell case (fixture CVE already stored by an earlier default-feed run in the same file) is flagged by the sweep, because its advisory's cursor is above the watermark and inside a 2000-cursor window. If a tcs-7 or tcs-11 case still fails because it pins the old "re-probe every run" premise, the builder lists it here with a TEST-CHANGE line and does not soften it.

## Performance and reads (BH-6946, performance at scale)

Tables read and 12-month row counts: `advisories` (about 1.0 M cursors today, about 1.5 M in 12 months); KV `kev:entries` (one value, about 2,000 entries, under 1 MB); KV `kev:sweep` (one value).
Normal run (catalog unchanged, no new advisories): 2 KV reads (parallel, `Promise.all`), 1 `MAX(cursor)` read (idx_advisories_cursor, one seek), 1 sweep read (range on idx_advisories_cursor, at most `sweep_window` = 2000 index entries), 0 writes, 0 KV puts. About 2 D1 statements, against 21 reads plus writes today.
Run with 8 new entries: + 1 match read (idx_advisories_cve_primary) + 1 batch of at most 8 updates + 1 KV put.
First run after deploy: the same load as one run today (21 match reads), with bounded batches and retry, once.
Indexes: `idx_advisories_cve_primary` (match, existing), `idx_advisories_cursor` (sweep and MAX, existing), PK (byIds). No new index. EXPLAIN QUERY PLAN tests for the sweep and byIds statements on seeded data (2,000 rows) in kev.tcs-110.
No screen, so no loading skeleton and no payload budget. No metered call: the KEV feed is a free public download; the dedup-before-spend rule does not apply. The per-run cap (`max_updates_per_run`) and the sweep window bound the work (D21).

## Iron laws that apply

- DB-driven config: new knobs `batch_size`, `sweep_window`, `d1_retry_attempts`, `d1_retry_base_ms` are `sources.config_json` keys read through `posIntConfig`, each literal a commented fallback (repo iron rule 5).
- Idempotent writes: `KEV_SQL.update` keeps `WHERE id = ? AND exploited = 0`, so a retried batch or a re-processed CVE never writes twice (repo iron rule 3, D16).
- Schema: additive-only satisfied (no migration). No new table, so no RLS, index or retention-table work. Tables looked at: `sources` (config row, not a catalog store), `advisory_cves` (CVE ids of advisories, not KEV entries), `backfill` (OSV ecosystem progress) — none holds KEV entries; KV holds them (A1). This plan adds no table.
- Retention: the two KV keys are overwritten in place and bounded by the catalog size; stated in the kev.ts header (A6).
- No UI, so sortable headers, list-over-cards, drill-down and 375 px rules do not apply. No LLM, so De-AI and model-id rules do not apply.
- Scalable tests: the KEV seam is `src/ingest/kev.ts` + `createKevFake`; the fake is the existing one; no contract test exists for KEV and this ticket adds none (the seam's fetch is unchanged). 0 real network calls, asserted by the fetch spy.
- Build discipline rules that bite: D1 (mutation check of each case), D2 (T4 case 5 goes through `runIngesters`), D9/D10 (narrow overload match, failure never recorded as ok), D12 (deferred/incomplete flags from measured counts), D21 (bounded work).

## Entry points

no user-facing entry point (a cron ingester change; the user-visible effect is `exploited: true` in the existing `/v1/check`, feed and webhooks).

## Shared files

None.

## System invariants

(a) Cross-run state: KV `kev:entries` (the done catalog) and KV `kev:sweep` (the cursor watermark). Defense: both are hints, not truth. A lost or stale value only causes re-work, because the advisory write is guarded by `exploited = 0`. An entry enters `kev:entries` only after all its advisory rows were written, so a lost write can never be skipped. The watermark moves only when every matched row in the window was written.
(b) Side effects: D1 updates of `advisories` (success: `exploited = 1`, `exploited_at`, new cursor; failure after retries: the run throws, nothing is marked done for that chunk, `last_error` is set by the registry). KV puts happen after the D1 writes (write-then-record ordering), so "recorded done without the flag written" is impossible. Status write: retried on overload; final failure is logged, and the next tick writes it again.
(c) Adversarial negatives for the overload matcher (must NOT retry): `D1_ERROR: no such table: advisories`, `D1_ERROR: UNIQUE constraint failed`, `KevHttpError`, a `TypeError`, a non-Error thrown string containing "overloaded" text but not an Error, `Error("D1 DB is overload")` (near miss). Matcher (must retry): the exact prod message, and the same text with a `D1_ERROR: ` prefix. All in kev.tcs-110 case 7.
(d) Neighbors: the `*/10` cron runs all sources in one sequential loop; retry waits add at most 15 s per failing statement to kev's turn (wall time, not CPU), far below the cron wall limit, and a source after kev still runs. `epss` runs before kev and is not changed (out of scope). Webhook enqueue (`src/queue/enqueue.ts`) reads `exploited_at`; kev still sets it to the run time, so enqueue is unchanged. The feed cursor: kev updates still bump the cursor, as today. No lock and no cap is shared with another lane.

## Requirements coverage

| Ticket words | Task | Test |
|---|---|---|
| "must not write the full catalog in one burst. Compare the downloaded catalog with what is stored and write only new or changed entries" | T2 | kev.tcs-110 case 1 (1,800 stored + 8 new: match binds hold only the 8, writes = 8) and case 2 (unchanged catalog: 0 match statements, 0 batches) |
| "in bounded batches (D1 batch() with a fixed chunk size)" | T2 | kev.tcs-110 case 3 (`batch_size: 3` with 8 rows: 3 batch calls of sizes 3, 3, 2) |
| "so a normal run writes tens of rows, not ~1,800" | T2 | kev.tcs-110 case 1 and case 2 |
| "A D1 overload error on one chunk is retried with backoff inside the run" | T1, T2 | kev.tcs-110 case 4 (first batch attempt throws overload; run ends ok, rows flagged, 2 attempts counted) |
| "A run that still fails records last_error and the next scheduled run tries again" | T1, T3 | status-write.tcs-110 case 5 (via `runIngesters`: always-overloaded batch → `last_error` holds the overload text; a second `runIngesters` with a healthy DB → `last_ok_at` set, `last_error` null, rows flagged) |
| "Nothing may stop the source from being scheduled" | T3 | status-write.tcs-110 case 6 (the `MARK_*` write throws overload once → `kev.last_run_at` still moves to this run's time; a source after kev also runs) |
| "Find out why kev had no run for 3 days ... fix that cause. State the cause in the PR body" | T3, T5 | status-write.tcs-110 case 6; PR body section "Cause of the 3-day gap" |
| "propagation of the exploited flag to stored advisories uses the same bounded batches" | T2 | kev.tcs-110 case 3 and case 8 (sweep flags a later-ingested advisory for a stored CVE, through the same batch path) |
| (negative) "not ~1,800" probes per run — the old every-run full probe must be gone | T2 | kev.tcs-110 case 2 pins 0 match statements for an unchanged catalog |
| "After deploy: kev.last_ok_at ... less than 24 h old" and "POST /v1/check marks CVE-2026-147577 ... exploited: true" | T5 (owed, post-deploy) | not run here; PR body lists both probes as owed after deploy |

## Acceptance tests

`tests/ingest/kev.tcs-110.test.ts` (vitest, `@cloudflare/vitest-pool-workers`, project `api`):
1. 1,800 stored entries (first run with a 1,800-CVE feed and no matching advisories) + a feed that adds 8, with 8 seeded advisories for the new CVEs and 5 for old CVEs (already exploited): the second run's match statements bind only the 8 new CVEs, `upserted = 8`, batch statements total 8, and `kev:entries` holds 1,808 entries.
2. Same catalog again: 0 match statements, 0 `batch()` calls, `upserted = 0`, no KV put of `kev:entries` (put counter via a KV proxy).
3. `batch_size: 3`, 8 rows to flag: `batch()` called with sizes [3, 3, 2]. A changed entry (same CVE, new `dateAdded`) is processed again and its stored copy updated.
4. First `batch()` attempt throws the overload error: the run ends with `errors = []`, the 8 rows have `exploited = 1`, 2 attempts for that batch.
5. (see status-write file)
7. Matcher table: `isD1Overload` true for the 2 positive cases, false for the 6 negatives in System invariants (c); `withD1Retry` rethrows a non-overload error after 1 call, and an overload error after `attempts` calls.
8. Sweep: a CVE already in `kev:entries`, then a new advisory upserted for it: the next run flags it (`exploited = 1`), with the update going through `batch()`. Sweep window `sweep_window: 5` with more rows past it: `incomplete = true`, and a third run reaches them.
9. EXPLAIN QUERY PLAN on 2,000 seeded advisories: `KEV_SQL.sweep` uses `idx_advisories_cursor`; `KEV_SQL.byIds` uses the primary key; neither shows a full `SCAN advisories`.
10. A cap hit (`max_updates_per_run: 2`, 4 new CVEs): the CVEs not done are absent from `kev:entries` and the next run flags them.

`tests/cron/status-write.tcs-110.test.ts`:
5. `runIngesters(envWithProxy, { kev }, now)` where every kev `batch()` throws overload (`d1_retry_attempts` via config row set in the test to 2, base 1 ms): `sources.kev.last_error` contains `D1 DB is overloaded` and `last_run_at` = the run time. Then `runIngesters(env, { kev }, later)`: `last_ok_at` = later, `last_error` null.
6. The first `UPDATE sources SET last_run_at` statement throws overload once: `kev.last_run_at` and `last_ok_at` still equal the run time (red today: stays at the old value). A second fake source after kev in the registry also gets its status written.
The test resets the kev `sources` row (config_json, last_*) that it changes, in `afterEach`.

Regression risk suites: `tests/ingest/kev.tcs-7.test.ts`, `tests/queue/enqueue.tcs-11.test.ts`, `tests/queue/enqueue-catchup.tcs-82.test.ts`, `tests/cron/run.tcs-2.test.ts`, `tests/routes/status-ledger.tcs-50.test.ts`, `tests/routes/site-freshness.tcs-35.test.ts`.

## QA screens

None in a browser. After deploy (owed, not run by the build): `curl -s https://tocsin.sh/v1/status | jq '.sources[] | select(.id=="kev")'` shows `last_ok_at` under 24 h old and `last_error` null; `POST https://tocsin.sh/v1/check` with a stored advisory for CVE-2026-147577 shows `exploited: true`.

## Reproduction

REPRO: npx vitest run tests/cron/status-write.tcs-110.test.ts tests/ingest/kev.tcs-110.test.ts
OBSERVED: an overload on the status write leaves `sources.kev.last_run_at` at its old value (only a `status_write_failed` log line); every run re-probes the whole catalog (21 match statements for 1,808 CVEs) and an overload on a batch fails the run with no retry.
EXPECTED: the status write is retried and lands; an unchanged catalog makes 0 match statements; 8 new entries make 8 writes in bounded batches; an overload on a batch is retried and the run ends ok.
ROOT CAUSE: src/ingest/kev.ts:73 (the loop probes every catalog CVE on every run, and src/ingest/kev.ts:98 sends one unbounded batch with no retry) and src/ingest/registry.ts:92 (a failed status write is caught and only logged, so `last_run_at` does not move).
BLAST RADIUS: `runIngesters` is called by `runCron` (src/cron/run.ts) for every source on the `*/10` cron; the status-write retry affects all 10 sources' status rows (success path unchanged). `kev.run` is reached through `defaultRegistry` and the enqueue tests; `src/queue/enqueue.ts` reads `exploited_at` that kev writes.

## Design collision check (BH-5791)

Checked 7 listed and 0 derived symbols against main 608b877a454d..608b877a454d and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 3
LINES: 220
DIFF_KB: 30

KIND: bug
SIZE: M
