# TCS-110 plan: KEV source, D1 overload on ingest, stale since 2026-12-03

Ticket: Fortunian/tocsin#110 (created 2026-12-11T20:46:48Z). The body is the spec. The thread holds one comment (7637013455, the harness status note on round 2); it changes no scope.
Already on main? `git log origin/main --since=2026-12-11T20:46:48Z` is empty, `git log origin/main -S withD1Retry` is empty, and origin/main is still 608b877. Nothing of this ticket is on main.
Round 3. Round 2 (build dir tocsin-TCS-110-202612112200, branch ticket/tcs-110-r2) got a review APPROVE. The pre-open self-check refused it on one VALIDATE line only: T5 grepped `gh pr view` before a PR existed, and the draft body had no cause text. This plan keeps the round-2 design. It changes 4 things: (1) the cause statement is in this preamble, so it reaches the PR body's Why section, and T5 checks `pr-body.md`; (2) the D1 spy test helper is declared in files to touch; (3) a lost `kev:sweep` key now resets the stored catalog too (round-2 review NOTE 3); (4) the sweep index is named correctly (`idx_advisories_exploited_cursor`).
CodeGraph: not available on this box. The file set comes from grep and reads (callers listed under Changed symbols and Acceptance tests).

Cause of the 3-day gap: kev ran on every 10-minute tick, but its status row was not written. Live `/v1/status` at 2026-12-11 ~22:05Z showed `php-runtime.last_run_at = 2026-12-11T21:51:01Z` and `python-runtime.last_run_at = 21:51:02Z`. `runIngesters` (`src/ingest/registry.ts`) runs sources one after another in `ORDER BY id`, and both of these run after kev. So the 21:51 tick passed kev, but `kev.last_run_at` stayed at 2026-12-08T13:31:13Z. The only path where a source runs and its `last_run_at` does not move is `src/ingest/registry.ts:86-94`: the `MARK_OK`/`MARK_FAILED` write throws and the catch only logs `status_write_failed`. That write runs right after kev's own 21 match reads and its unbounded batches, inside the same overloaded 10 s D1 window (and `epss`, which runs just before kev, writes up to 20 x 500 rows). Fix: the status write retries on a D1 overload (T3), and kev stops spending the window (T2). Not verified here: Workers logs (no Cloudflare token on this box), so no `status_write_failed` log line was read; the cause rests on the live timestamps and the code path.

## Spec changes from comments
none

## Findings (read from code at 608b877)

- `src/ingest/kev.ts:73` probes the WHOLE catalog every run: 1,825 CVEs in 21 `SELECT ... WHERE cve_primary IN (90 binds) AND exploited = 0` statements, on the `*/10` cron. Nothing compares the catalog with an earlier run.
- `src/ingest/kev.ts:98` sends one `db.batch()` per 90-CVE chunk, with no size bound and no retry.
- `src/ingest/registry.ts:86-94`: a failed status write is caught and only logged (see "Cause of the 3-day gap" above).

## ASSUMPTIONS

- A1. "Compare the downloaded catalog with what is stored": the stored catalog is ONE KV value in the existing `CURSORS` namespace (key `kev:entries`), not a new D1 table. Why: KV is where this repo keeps ingest state (`cursor:nvd`, `epss:state`); no migration and no new table; a new table would need a migration and an edit to `tests/worker/migrations.tcs-1.test.ts`, which pins the migration list. The value holds each entry's raw KEV object (data independence: our own copy of what we read). Other reading: a `kev_entries` D1 table with a PK on `cve_id`; I would have added migration 0034 with its index and a retention rule.
- A2. "Write only new or changed entries": an entry is new when its CVE is not in the snapshot, and changed when `canonicalJson(entry)` differs from the stored copy. Both go through the advisory match and flag step. Removed entries leave the snapshot; `exploited` is never set back to false (existing rule in kev.ts).
- A3. Flagging advisories that are ingested LATER for a CVE already in the snapshot (today every run re-probes all CVEs, so this works today) moves to a bounded sweep over the advisory cursor, with a watermark in KV key `kev:sweep`. Without it the diff would regress the exploited flag for new advisories of old KEV CVEs. Other reading: drop the sweep; I rejected it as wrong-data.
- A4. The retry classifies narrowly: only an `Error` whose message contains `D1 DB is overloaded` is retried. Every other error rethrows at once. Backoff is exponential from a base, no jitter, so tests are deterministic.
- A5. The knobs are keys of `sources.config_json` of each source, read through `posIntConfig` with a documented code fallback (the same pattern as the existing `max_updates_per_run`). No migration seeds them; the knob read exists, and `{}` uses the fallbacks. Other reading: seed the values with a migration.
- A6. The retention note for `kev:entries` and `kev:sweep` goes into the header of `src/ingest/kev.ts` and the PR body, not `docs/RETENTION.md` (a shared page; one line there is a follow-up after this merges). Both keys are one value each, overwritten in place, bounded by the catalog size.
- A7. If `kev:sweep` is absent, the run treats `kev:entries` as empty too (full re-probe once, the same load as one run today) and sets the watermark to `MAX(cursor)` read before the probe. This closes round-2 review NOTE 3 (a lost sweep key alone could skip an advisory). Other reading: keep the stored entries; rejected because it can skip a flag.
- A8. The 6 tests that are red on main (tests/queue/health.tcs-11, tests/watch/*.tcs-37; a fixed 2026-10-21 `published_at` that aged past `webhooks.max_event_age_days`) are not in this ticket's scope. Round 2 carried a fixture fix commit (5b657d3) for them; this plan does not, because it edits other tickets' helpers. The PR body names them as pre-existing on 608b877. Other reading: carry 5b657d3 with TEST-CHANGE lines.

## Files to touch

- `src/ingest/d1-retry.ts` (new)
- `src/ingest/kev.ts`
- `src/ingest/registry.ts`
- `tests/ingest/d1-spy.tcs-110.ts` (new, test helper: D1 and KV proxies with counters and an error injector)
- `tests/ingest/kev.tcs-110.test.ts` (new)
- `tests/cron/status-write.tcs-110.test.ts` (new)

## Verify (run, not edited)

- `npm run typecheck`
- `npx vitest run tests/ingest/kev.tcs-7.test.ts tests/queue/enqueue.tcs-11.test.ts tests/queue/enqueue-catchup.tcs-82.test.ts tests/cron/run.tcs-2.test.ts tests/routes/status-ledger.tcs-50.test.ts tests/routes/site-freshness.tcs-35.test.ts`
- `npm test` (once, at the end; expect the 6 pre-existing failures of A8 and no other)

## Sibling claims (not touched)

`/root/harness/state/claims/tocsin/` is empty at plan time. No overlap.

## Tasks

### T1. D1 overload retry helper (`src/ingest/d1-retry.ts`, new)
- `export function isD1Overload(err: unknown): boolean`: true only when `err instanceof Error` and `err.message` contains `D1 DB is overloaded`.
- `export interface D1RetryOptions { attempts: number; baseMs: number; sleep?: (ms: number) => Promise<void> }`.
- `export async function withD1Retry<T>(fn: () => Promise<T>, opts: D1RetryOptions): Promise<T>`: call `fn`; on an overload error wait `baseMs * 2^(n-1)` and try again, up to `attempts` calls in total; then rethrow the last error. Any other error rethrows at once.
- `export function d1RetryConfig(raw, source): { attempts, baseMs }`: reads `d1_retry_attempts` (fallback 5) and `d1_retry_base_ms` (fallback 1000) with `posIntConfig`. A comment names the config keys as the knobs. Defaults give 1+2+4+8 = 15 s of waits, longer than the 10 s D1 window.
VALIDATE: `npx vitest run tests/ingest/kev.tcs-110.test.ts -t "matcher"` passes, and `npm run typecheck` exits 0.
SATISFIES: "A D1 overload error on one chunk is retried with backoff inside the run."

### T2. KEV diff against the stored catalog, bounded batches, sweep (`src/ingest/kev.ts`)
Flow of `run`:
1. Fetch and parse the feed as today (`KevHttpError`, `KevFormatError` unchanged). New `kevEntries(body)`: map CVE -> raw entry object for well-formed ids (same filter as `kevCves`, which stays exported and unchanged).
2. Read KV `kev:entries` (`{ v: 1, entries: Record<cve, entry> }`) and KV `kev:sweep` (`{ after: number }`) in parallel (`Promise.all`). Absent or unparseable `kev:entries` = empty snapshot.
3. If `kev:sweep` is absent: read `SELECT MAX(cursor) AS m FROM advisories` BEFORE step 4, use it as the watermark, and treat the snapshot as empty (A7).
4. `todo` = CVEs that are new or changed (A2), sorted. Unchanged CVEs make no D1 statement.
5. For each chunk of 90 todo CVEs: run `KEV_SQL.match` (unchanged SQL) through `withD1Retry`. Build the update statements as today. Send them in `db.batch()` calls of at most `batch_size` statements (knob `batch_size`, fallback 50), each through `withD1Retry`. A CVE is "done" only when all its unflagged rows were written. The existing `max_updates_per_run` cap stays: when it is hit, the remaining CVEs are not done and count as `deferred`.
6. Sweep: `maxCursor` from `SELECT MAX(cursor)` (one index seek); `hi = min(after + sweep_window, maxCursor)` (knob `sweep_window`, fallback 2000). `KEV_SQL.sweep`: `SELECT id, cve_primary FROM advisories WHERE exploited = 0 AND cursor > ? AND cursor <= ? AND cve_primary IS NOT NULL ORDER BY cursor`. Keep rows whose `cve_primary` is in the current catalog; read their `doc_json` with `KEV_SQL.byIds` (`SELECT id, cve_primary, doc_json FROM advisories WHERE id IN (...) AND exploited = 0`, chunks of 90) and flag them with the same bounded, retried batches. Move the watermark to `hi` only when every matched row was written (cap not hit). `incomplete` when anything is deferred or `hi < maxCursor`.
7. KV writes in a `finally`: put `kev:entries` with the previous unchanged entries plus the done todo entries (entries not done keep their OLD stored copy or stay absent, so the next run tries them again), only when it differs from what was read. Put `kev:sweep` only when the watermark moved or was first set. A KV put failure inside `finally` is logged and never hides the run's own error.
8. Result: `upserted` = rows changed, `fetched: 1`, new `summary` line `new=<n> changed=<n> unchanged=<n> swept=<n>` (measured counts).
Header comment: the KV keys, their format, that they are overwritten in place (bounded by the catalog size, about 1,800 entries plus about 200 a year, one value each), no delete job needed (retention rule, A6), and the knob list.
VALIDATE: `npx vitest run tests/ingest/kev.tcs-110.test.ts` passes, and `npx vitest run tests/ingest/kev.tcs-7.test.ts tests/queue/enqueue.tcs-11.test.ts tests/queue/enqueue-catchup.tcs-82.test.ts` passes.
SATISFIES: "Compare the downloaded catalog with what is stored and write only new or changed entries, in bounded batches (D1 batch() with a fixed chunk size), so a normal run writes tens of rows, not ~1,800." and "The propagation of the exploited flag to stored advisories uses the same bounded batches."

### T3. Status write survives a D1 overload (`src/ingest/registry.ts`)
- Wrap the `MARK_OK` and `MARK_FAILED` writes in `withD1Retry`, with `d1RetryConfig` read from the row's parsed config (fallbacks when `config_json` does not parse). On final failure the existing `status_write_failed` log line stays, and the loop goes to the next source as today.
- No change to the source order, the schedule or `ENABLED_SOURCES_SQL`.
VALIDATE: `npx vitest run tests/cron/status-write.tcs-110.test.ts tests/cron/run.tcs-2.test.ts` passes.
SATISFIES: "Find out why kev had no run for 3 days after 2026-12-08 (other sources ran) and fix that cause." and "A run that still fails records last_error and the next scheduled run tries again. Nothing may stop the source from being scheduled."

### T4. Tests (`tests/ingest/d1-spy.tcs-110.ts`, `tests/ingest/kev.tcs-110.test.ts`, `tests/cron/status-write.tcs-110.test.ts`)
Every test uses the existing `createKevFake` (0 network calls; a `fetch` spy with a refused counter, as in kev.tcs-7), unique CVE ids, and a `beforeEach` that deletes KV `kev:entries` and `kev:sweep`, so no test depends on order. `d1-spy.tcs-110.ts` wraps `env.DB` (`prepare` and `batch` forwarded, with statement and batch-size counters and an error injector that throws `new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.")`) and `env.CURSORS` (put counter). Config passes `d1_retry_base_ms: 1` so no test waits.
VALIDATE: `npx vitest run tests/ingest/kev.tcs-110.test.ts tests/cron/status-write.tcs-110.test.ts` passes, and the same command fails on the code at 608b877 (red before green, recorded in red.txt).
SATISFIES: the ticket's "Acceptance tests" list ("with 1,800 stored entries and a catalog that adds 8, the run performs writes for 8 entries only; a D1 error on the first attempt of a chunk is retried and the run ends ok; a run that fails on every retry leaves last_error set, and the next scheduled run executes").

### T5. Cause in the PR body
The "Cause of the 3-day gap" paragraph is in this plan's preamble, so the harness copies it into the PR body's Why section. The builder keeps it there and adds the post-deploy probes as owed (not run) and the `[NOTE] not verified here: Workers logs` line.
VALIDATE: `grep -c "Cause of the 3-day gap" pr-body.md` returns 1 or more.
SATISFIES: "State the cause in the PR body."

```pr-body-requires
Cause of the 3-day gap <- T5, ticket Scope line 3
## Assumptions <- plan contract
```

## Changed symbols

- function `run` (kev ingester, `src/ingest/kev.ts`): diffs the catalog against KV `kev:entries`, writes in bounded batches with retry, adds the cursor sweep. Callers: `defaultRegistry` via `runIngesters`, and tests kev.tcs-7, enqueue.tcs-11, enqueue-catchup.tcs-82. callers: left alone: the RunResult shape is unchanged.
- format `KV kev:entries`: new, `{ v: 1, entries: { [cve]: <raw KEV entry> } }`. Writer and reader: `src/ingest/kev.ts` only.
- format `KV kev:sweep`: new, `{ after: <cursor> }`. Writer and reader: `src/ingest/kev.ts` only.
- function `KEV_SQL.sweep`, `KEV_SQL.byIds`, `KEV_SQL.maxCursor`: new statements. `KEV_SQL.match` and `KEV_SQL.update` unchanged.
- function `kevEntries`: new export next to `kevCves` (unchanged).
- function `withD1Retry`, `isD1Overload`, `d1RetryConfig`: new (`src/ingest/d1-retry.ts`).
- function `runIngesters`: status writes retried on D1 overload. Callers: `runCron` (`src/cron/run.ts`), `tests/cron/run.tcs-2.test.ts`. callers: left alone: behavior on success is unchanged.

## Tests that must change

None. kev.tcs-7 cases keep passing under the diff: each test seeds new CVEs, so they are "new" for the diff; a CVE stored by an earlier run in the same file is flagged by the sweep. Round 2 proved this (kev.tcs-7, enqueue.tcs-11, enqueue-catchup.tcs-82: 37 passed). If a case still fails because it pins the old "re-probe every run" premise, the builder lists it here with a TEST-CHANGE line and does not soften it.

## Performance and reads (BH-6946, performance at scale)

Tables and 12-month row counts: `advisories` (about 1.0 M cursors today, about 1.5 M in 12 months); KV `kev:entries` (one value, about 2,000 entries, under 1 MB); KV `kev:sweep` (one value).
Normal run (catalog unchanged, no new advisories): 2 KV reads in parallel, 1 `MAX(cursor)` read (`idx_advisories_cursor`, one seek), 1 sweep read (`idx_advisories_exploited_cursor` range, at most `sweep_window` cursor values), 0 writes, 0 KV puts. About 2 D1 statements, against 21 reads plus writes today.
Run with 8 new entries: + 1 match read (`idx_advisories_cve_primary`) + 1 batch of at most 8 updates + 1 KV put.
First run after deploy: the same load as one run today (21 match reads), with bounded batches and retry, once.
Indexes: `idx_advisories_cve_primary` (match, existing), `idx_advisories_exploited_cursor` (sweep, existing, migrations/0003_settings.sql:13), `idx_advisories_cursor` (MAX, existing), PK (byIds). No new index. EXPLAIN QUERY PLAN test on 2,000 seeded advisories in kev.tcs-110 case 9.
No screen, so no loading skeleton and no payload budget. No metered call: the KEV feed is a free public download, so dedup-before-spend does not apply. The per-run cap (`max_updates_per_run`) and the sweep window bound the work.

## Iron laws that apply

- DB-driven config: new knobs `batch_size`, `sweep_window`, `d1_retry_attempts`, `d1_retry_base_ms` are `sources.config_json` keys read through `posIntConfig`; each literal is a commented fallback (repo iron rule 5).
- Idempotent writes: `KEV_SQL.update` keeps `WHERE id = ? AND exploited = 0`, so a retried batch or a re-processed CVE never writes twice (repo iron rule 3).
- Schema: no migration, no new table, so no RLS, index or retention-table work.
- Tables looked at:
  - none: this plan adds no table. Looked at `sources` (config row, not a catalog store), `advisory_cves` (CVE ids of advisories, not KEV entries), `backfill` (OSV ecosystem progress); none holds KEV entries, and KV holds them (A1).
- Retention: the two KV keys are overwritten in place and bounded by the catalog size; stated in the kev.ts header (A6).
- No UI: sortable headers, list-over-cards, drill-down and 375 px rules do not apply. No LLM: De-AI and model-id rules do not apply.
- Scalable tests: the KEV seam is `src/ingest/kev.ts` + `createKevFake`; the fake is the existing one; no contract test exists for KEV and this ticket adds none (the seam's fetch is unchanged). 0 real network calls, asserted by the fetch spy.
- Build discipline rules that bite: D1 (each case seen red by a mutation of its src change), D8 (the unrun post-deploy probes and the unread Workers logs ride in the PR body as `not verified here`), D65 (new tests in per-ticket files only), D67 (`Refs #110`, not `Closes`, because the post-deploy acceptance item is owed).

## Entry points

no user-facing entry point (a cron ingester change; the user-visible effect is `exploited: true` in the existing `/v1/check`, feed and webhooks).

## Shared files

None.

## System invariants

(a) Cross-run state: KV `kev:entries` (the done catalog) and KV `kev:sweep` (the cursor watermark). Both are hints, not truth. A lost or stale value only causes re-work, because the advisory write is guarded by `exploited = 0`, and a lost `kev:sweep` resets `kev:entries` too (A7). An entry enters `kev:entries` only after all its advisory rows were written, so a failed write is never skipped. The watermark moves only when every matched row in the window was written.
(b) Side effects: D1 updates of `advisories` (success: `exploited = 1`, `exploited_at`, new cursor; failure after retries: the run throws, nothing is marked done for that chunk, `last_error` is set by the registry). KV puts happen after the D1 writes, so "recorded done without the flag written" is impossible by construction. Status write: retried on overload; a final failure is logged, and the next tick writes it again.
(c) Adversarial negatives for the overload matcher (must NOT retry): `D1_ERROR: no such table: advisories`, `D1_ERROR: UNIQUE constraint failed`, `KevHttpError`, a `TypeError`, a thrown string (not an Error) holding the overload text, `Error("D1 DB is overload")` (near miss). Must retry: the exact prod message, and the same text with a `D1_ERROR: ` prefix. All in kev.tcs-110 case 7.
(d) Neighbors: the `*/10` cron runs all sources in one sequential loop; retry waits add at most 15 s per failing statement to a source's turn (wall time, not CPU), and a source after kev still runs. `epss` runs before kev and is not changed (out of scope). Webhook enqueue (`src/queue/enqueue.ts`) reads `exploited_at`; kev still sets it to the run time, so enqueue is unchanged. kev updates still bump the cursor, as today. No lock and no cap is shared with another lane.

## Requirements coverage

| Ticket words | Task | Test |
|---|---|---|
| "The KEV ingest must not write the full catalog in one burst. Compare the downloaded catalog with what is stored and write only new or changed entries" | T2 | kev.tcs-110 case 1 (1,800 stored + 8 new: match binds hold only the 8, writes = 8) and case 2 (unchanged catalog: 0 match statements, 0 batches) |
| "in bounded batches (D1 `batch()` with a fixed chunk size)" | T2 | kev.tcs-110 case 3 (`batch_size: 3` with 8 rows: batch sizes [3, 3, 2]) |
| "so a normal run writes tens of rows, not ~1,800" | T2 | kev.tcs-110 cases 1 and 2 |
| "A D1 overload error on one chunk is retried with backoff inside the run" | T1, T2 | kev.tcs-110 case 4 (first batch attempt throws overload; run ends ok, rows flagged, 2 attempts) and case 7 (matcher and limits) |
| "A run that still fails records `last_error` and the next scheduled run tries again" | T1, T3 | status-write.tcs-110 case 5 |
| "Nothing may stop the source from being scheduled" | T3 | status-write.tcs-110 case 6 |
| "Find out why `kev` had no run for 3 days after 2026-12-08 (other sources ran) and fix that cause" | T3 | status-write.tcs-110 case 6 (red on 608b877) |
| "State the cause in the PR body" | T5 | `grep -c "Cause of the 3-day gap" pr-body.md` >= 1 |
| "The propagation of the `exploited` flag to stored advisories uses the same bounded batches" | T2 | kev.tcs-110 cases 3 and 8 (the sweep flags a later-ingested advisory through the same batch path) |
| (negative) the every-run full probe of ~1,800 CVEs must be gone | T2 | kev.tcs-110 case 2 pins 0 match statements for an unchanged catalog |
| "After deploy: `kev.last_ok_at` ... less than 24 h old, and `POST /v1/check` marks ... CVE-2026-147577 as `exploited: true`" | T5 (owed, post-deploy) | not run here; the PR body lists both probes as owed |

## Acceptance tests

`tests/ingest/kev.tcs-110.test.ts` (vitest, `@cloudflare/vitest-pool-workers`):
1. 1,800 stored entries (first run with a 1,800-CVE feed) + a feed that adds 8, with 8 seeded advisories for the new CVEs and 5 already-exploited ones for old CVEs: the second run's match statements bind only the 8 new CVEs, `upserted = 8`, batch statements total 8, and `kev:entries` holds 1,808 entries.
2. Same catalog again: 0 match statements, 0 `batch()` calls, `upserted = 0`, no KV put of `kev:entries`.
3. `batch_size: 3`, 8 rows to flag: `batch()` sizes [3, 3, 2]. A changed entry (same CVE, new `dateAdded`) is processed again and its stored copy updated.
4. First `batch()` attempt throws the overload error: the run ends with `errors = []`, the 8 rows have `exploited = 1`, 2 attempts for that batch. 4b: overload on every attempt: the run throws and `kev:entries` does not gain those CVEs.
7. Matcher table: `isD1Overload` true for the 2 positive cases and false for the 6 negatives of System invariants (c); `withD1Retry` rethrows a non-overload error after 1 call, and an overload error after `attempts` calls. (Test name contains "matcher".)
8. Sweep: a CVE already in `kev:entries`, then a new advisory upserted for it: the next run flags it through `batch()`. With `sweep_window: 5` and more rows past it: `incomplete = true`, and a third run reaches them. 8b: `kev:sweep` deleted while `kev:entries` stays: the next run re-probes the full catalog and flags an unflagged advisory of an old CVE (A7).
9. EXPLAIN QUERY PLAN on 2,000 seeded advisories: `KEV_SQL.sweep` uses `idx_advisories_exploited_cursor`; `KEV_SQL.byIds` uses the primary key; neither shows a full `SCAN advisories`.
10. Cap hit (`max_updates_per_run: 2`, 4 new CVEs): the CVEs not done are absent from `kev:entries`, and the next run flags them.

`tests/cron/status-write.tcs-110.test.ts`:
5. `runIngesters(envWithSpy, { kev }, now)` where every kev `batch()` throws overload (config row `d1_retry_attempts: 2`, `d1_retry_base_ms: 1`): `sources.kev.last_error` contains `D1 DB is overloaded` and `last_run_at` = the run time. Then `runIngesters(env, { kev }, later)`: `last_ok_at` = later, `last_error` null, rows flagged.
6. The first `UPDATE sources SET last_run_at` statement throws overload once: `kev.last_run_at` and `last_ok_at` still equal the run time (red on 608b877: stays at the old value). A second fake source after kev also gets its status written.
The test restores the kev `sources` row (config_json, last_*) in `afterEach`.

Regression risk suites: `tests/ingest/kev.tcs-7.test.ts`, `tests/queue/enqueue.tcs-11.test.ts`, `tests/queue/enqueue-catchup.tcs-82.test.ts`, `tests/cron/run.tcs-2.test.ts`, `tests/routes/status-ledger.tcs-50.test.ts`, `tests/routes/site-freshness.tcs-35.test.ts`.

## QA screens

None in a browser. After deploy (owed, not run by the build): `curl -s https://tocsin.sh/v1/status | jq '.sources[] | select(.id=="kev")'` shows `last_ok_at` under 24 h old and `last_error` null; `POST https://tocsin.sh/v1/check` with a stored advisory for CVE-2026-147577 shows `exploited: true`.

## Reproduction

REPRO: npx vitest run tests/cron/status-write.tcs-110.test.ts tests/ingest/kev.tcs-110.test.ts
OBSERVED: an overload on the status write leaves `sources.kev.last_run_at` at its old value (only a `status_write_failed` log line); every run re-probes the whole catalog (21 match statements for 1,808 CVEs); an overload on a batch fails the run with no retry.
EXPECTED: the status write is retried and lands; an unchanged catalog makes 0 match statements; 8 new entries make 8 writes in bounded batches; an overload on a batch is retried and the run ends ok.
ROOT CAUSE: src/ingest/registry.ts:94
BLAST RADIUS: `runIngesters` is called by `runCron` (src/cron/run.ts) for every source on the `*/10` cron; the status-write retry affects the status rows of all sources (success path unchanged). The burst itself lives at src/ingest/kev.ts:73 (full probe every run) and src/ingest/kev.ts:98 (unbounded batch, no retry). `kev.run` is reached through `defaultRegistry` and the enqueue tests; `src/queue/enqueue.ts` reads the `exploited_at` that kev writes.

## Design collision check (BH-5791)

Checked 7 listed and 0 derived symbols against main 608b877a454d..608b877a454d and 1 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 3
LINES: 230
DIFF_KB: 32

KIND: bug
SIZE: M
