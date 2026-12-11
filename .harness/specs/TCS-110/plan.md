# Plan: TCS-110, KEV source: D1 overload on ingest, stale since 2026-12-03

Ticket: Fortunian/tocsin#110 (created 2026-12-11T20:46:48Z). Thread: 0 comments. The body is the spec.
Already on main? `git log origin/main --since=2026-12-11T20:46:48Z` is empty. `src/ingest/kev.ts` and `src/ingest/registry.ts` have no change since the ticket. Nothing is done on main.
CodeGraph: NOT AVAILABLE on this box. File set came from grep over `src/` and `tests/` (callers listed under Regression risk).

## Spec changes from comments

none

## Live evidence (read 2026-12-11 ~21:12Z, `curl -s https://tocsin.sh/v1/status`)

- `kev`: `last_run_at 2026-12-08T13:31:13Z`, `last_ok_at 2026-12-03T02:52:39Z`, `last_error "Error: D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window."`.
- Sources run in one cron call, in `ORDER BY id` (bun-runtime, deno-runtime, epss, kev, node-eol, node-runtime, nvd, osv, php-runtime, python-runtime).
- In the 21:10Z tick: bun-runtime 21:10:52, deno-runtime 21:10:53, epss 21:10:53.7 got a status write. kev, node-eol, node-runtime, nvd and osv did NOT (their `last_run_at` stays at 21:01Z or older). php-runtime 21:11:03.3 and python-runtime 21:11:03.9 did. That is a ~10 s gap with 5 lost status writes, directly after kev.

## Cause of "no run for 3 days" (goes into the PR body)

kev did run every 10 minutes. Its status write was lost.
1. kev reads all ~1,825 catalog CVEs in 21 IN-list SELECTs and rewrites up to 500 `doc_json` rows in batches of up to 90 statements, every tick (`src/ingest/kev.ts:73`, `src/ingest/kev.ts:98`). That burst passes D1's 10-second resource window and kev throws `D1 DB is overloaded`.
2. The registry then writes `MARK_FAILED` for kev at once, in the same 10-second window. That write also fails with the overload error. The registry catches it, logs `status_write_failed` and moves on (`src/ingest/registry.ts:90-94`). So `last_run_at` stays at 2026-12-08 and the source looks unscheduled.
3. The next sources (node-eol .. osv) hit the same window, so their status writes are also lost in that tick (the 21:10Z evidence above).
4. A failed batch throws away the whole run's progress, so the next tick starts the same burst again. The loop never ends.
Fix: (a) kev stops the burst (Tasks 2-4). (b) The status write retries with backoff, so a lost write cannot hide a run again (Task 5).

## Reproduction

REPRO: npx vitest run --project api tests/ingest/kev.tcs-110.test.ts (the cases "1,800 stored + 8 added writes for 8 entries only", "a D1 overload on the first attempt of a chunk is retried and the run ends ok" and "a status write that hits the overload once is retried and last_run_at is set" fail against 608b877)
OBSERVED: a second run over a 1,808-CVE catalog after a 1,800-CVE run sends 21 IN-list SELECTs (all 1,808 CVEs again). One overload error on the first `db.batch` throws out of `kev.run`. One overload error on the `MARK_FAILED` write leaves `last_run_at` unchanged.
EXPECTED: the second run reads and writes only for the 8 new CVEs (1 IN-list SELECT, 8 UPDATEs). An overload on a chunk is retried with backoff and the run ends ok. A status write is retried and `last_run_at` is set.
ROOT CAUSE: src/ingest/kev.ts:73 (the loop re-reads every catalog CVE each run, with no stored catalog to diff against) and src/ingest/kev.ts:98 (one unretried `db.batch` per 90-CVE chunk); src/ingest/registry.ts:94 (a failed status write is swallowed with no retry).
BLAST RADIUS: `kev.run` is called by `runIngesters` (src/ingest/registry.ts, via `defaultRegistry`) from the */10 cron, and directly by tests/ingest/kev.tcs-7.test.ts and tests/queue/enqueue.tcs-11.test.ts. `runIngesters` runs every source, so the Task 5 retry touches every ingester's status write; callers: the cron entry and tests/cron/run.tcs-2.test.ts, tests/routes/status-ledger.tcs-50.test.ts. `exploited`/`exploited_at`/`cursor` written by kev are read by webhook enqueue (src/queue/enqueue.ts), `/v1/check`, the feed and the site.

## Scope

1. KEV ingest stores what it saw (a catalog snapshot) and diffs the downloaded catalog against it. Only new or changed entries cause work. Writes go in bounded `db.batch()` chunks of a fixed size (knob).
2. A D1 overload error on one chunk (read or write) is retried with exponential backoff inside the run. A run that still fails throws; the registry records `last_error`; the next tick runs kev again. Nothing disables the source.
3. The cause of the 3-day gap is the lost status write (above). Fix it with a retried status write. State the cause in the PR body.
4. The `exploited` propagation uses the same bounded, retried batches.

## Design

### Stored catalog: one KV key, not a new table

- Key `kev:state` in the `CURSORS` KV namespace (the repo's store for ingest cursors, CLAUDE.md "KV for ingest cursors"; `epss:state` is the precedent in src/ingest/epss.ts).
- Value JSON: `{"v":1,"advisory_after":<int cursor>,"entries":{"<CVE id>":"<fp>"}}`. `fp` = first 16 hex chars of SHA-256 of the canonical JSON of that CVE's feed entries. ~1,825 entries, about 70 KB. KV max value is 25 MB.
- Why KV: a D1 table would add ~1,825 D1 writes on its first run (the load we must remove), needs a migration, indexes and a retention entry. The snapshot is one overwritten value: it does not grow by row, so no retention job. Loss of the key is safe (see invariants).

### One run, in order

1. Read `kev:state` (retry not needed: KV). Absent or bad JSON or `v != 1`: treat as empty snapshot, and set `advisory_after = SELECT COALESCE(MAX(cursor),0) FROM advisories` (1 statement, read before any write).
2. Fetch the feed (unchanged error handling: `KevHttpError`, `KevFormatError`). Build `entries: Map<cve, fp>` with new `kevEntries(body)`. `kevCves` stays (tests use it).
3. Diff: `added` = in feed, not in snapshot. `changed` = in both, fp differs. `unchanged` = rest. `removed` = in snapshot, not in feed (dropped from the new snapshot; `exploited` is never set back to false, as today).
4. Step A, new CVEs: for `added` in sorted order, in IN-list chunks of 90 (D1's 100 bound-parameter limit, a platform limit, kept as a constant): `KEV_SQL.match` now selects `id, cve_primary` only (no `doc_json`), `AND exploited = 0`, served by `idx_advisories_cve_primary`. Group hits by CVE.
5. Step B, late advisories: `KEV_SQL.late`: `SELECT id, cve_primary, cursor FROM advisories WHERE exploited = 0 AND cursor > ? ORDER BY cursor LIMIT ?` (served by `idx_advisories_exploited_cursor (exploited, cursor)`), bound by knob `late_scan_rows`. Keep rows whose `cve_primary` is in the new snapshot's processed set. This catches an advisory ingested after its CVE entered KEV (today's behavior re-checks every CVE every run; without Step B that case would stop being flagged).
6. Writes, shared budget `max_updates_per_run` (existing knob, default 500): for each target advisory, read its `doc_json` by `id IN (...)` in chunks (`KEV_SQL.docs`, PK), build the doc with `checked()` and `appendSource()` exactly as today, and send `KEV_SQL.update` (unchanged SQL, `WHERE id = ? AND exploited = 0`, so a repeat is a no-op) in `db.batch()` chunks of knob `write_chunk`. Every read and every batch goes through `withD1Retry`.
7. A CVE enters the new snapshot only after every hit of that CVE is written. A CVE with a `checked()` error, or with hits left over at the budget, stays out of the snapshot, so the next run treats it as `added` again. Step B advances `advisory_after` only up to the cursor just before its first unwritten hit; when the page is not full, to the page's last cursor.
8. Write `kev:state` once at the end (after all D1 writes). `changed` entries only update the snapshot: a changed KEV entry does not change our advisory data.
9. Result: `fetched 1`, `upserted` = UPDATE changes, `deferred` = hits left at the budget, `incomplete = deferred > 0`, `errors` as today. A new `summary` line `kev: added=<n> changed=<n> removed=<n> late=<n> written=<n> deferred=<n>` for the run log.

### Retry helper (new file `src/ingest/d1-retry.ts`)

- `isD1Overload(err)`: true only when the message matches `/D1 DB is overloaded/` or `/Too many resources consumed/`.
- `withD1Retry(fn, {attempts, baseMs, sleep?})`: calls `fn`; on an overload error waits `baseMs * 2^(n-1)` and retries, up to `attempts` calls total; any other error, or the last overload, is thrown unchanged. `sleep` defaults to `setTimeout`; tests pass a recorder.
- Defaults: `attempts 4`, `baseMs 2000` (waits 2 s, 4 s, 8 s = 14 s, longer than D1's 10-second window).
- A `db.batch()` is one transaction in D1, so a retried batch never half-applies.

### Status write (src/ingest/registry.ts)

- `MARK_OK` / `MARK_FAILED` go through `withD1Retry`, with `retry_attempts` / `retry_base_ms` read from that source's parsed `config_json` (fallback to the helper defaults when absent or when the config does not parse).
- After the last retry the error is still logged as `status_write_failed` and the loop goes to the next source (unchanged: one source never stops the others).

### Knobs (repo iron rule 5: keys of `sources.config_json` row `kev`, code fallback in `DEFAULTS` with a comment naming the row)

| key | fallback | why |
|---|---|---|
| `max_updates_per_run` | 500 (existing) | advisory updates per run |
| `write_chunk` | 25 | statements per `db.batch()` |
| `late_scan_rows` | 2000 | Step B page size (id, cve, cursor only, ~60 B/row) |
| `retry_attempts` | 4 | calls per chunk, overload only |
| `retry_base_ms` | 2000 | first backoff wait |

No seed migration: the repo's existing pattern is code fallback when the key is absent (`max_updates_per_run`, `epss.page_size`). Prod keeps `config_json` as is.

## Files to touch

- `src/ingest/kev.ts` (modify): snapshot diff, Step A/B, budgeted chunked writes, knobs, `kevEntries`, `KEV_STATE_KEY`, `KEV_SQL.late`, `KEV_SQL.docs`, `KEV_SQL.maxCursor`.
- `src/ingest/d1-retry.ts` (create): `isD1Overload`, `withD1Retry`, `D1_RETRY_DEFAULTS`.
- `src/ingest/registry.ts` (modify): status writes through `withD1Retry`.
- `tests/ingest/kev.tcs-110.test.ts` (create): ticket acceptance tests.
- `tests/ingest/d1-retry.tcs-110.test.ts` (create): decision-rule table for `isD1Overload` and backoff schedule.
- `tests/ingest/registry-status-retry.tcs-110.test.ts` (create): status write retry and next-run-executes.
- `tests/ingest/d1-flaky.tcs-110.ts` (create): test helper, a D1 wrapper that counts statements and throws an overload error on chosen calls.

## Verify (run, not edited)

- `npm test` (all suites), `npm run typecheck`.
- tests/ingest/kev.tcs-7.test.ts, tests/queue/enqueue.tcs-11.test.ts, tests/cron/run.tcs-2.test.ts, tests/routes/status-ledger.tcs-50.test.ts (regression).

## Tests that must change

None. The tcs-7 cases keep passing: `max_updates_per_run 1` with 2 one-hit CVEs gives 1 now / 1 next run; the Log4Shell case (advisory seeded after an earlier run) is caught by Step B; the EXPLAIN case still runs `KEV_SQL.match(90)` on `idx_advisories_cve_primary`.

## Tasks

### T1. Retry helper
Create `src/ingest/d1-retry.ts` as in Design.
VALIDATE: npx vitest run --project api tests/ingest/d1-retry.tcs-110.test.ts
SATISFIES: "A D1 overload error on one chunk is retried with backoff inside the run."

### T2. Catalog snapshot and diff
`kevEntries`, `KEV_STATE_KEY = "kev:state"`, read/parse/write of the state, `added/changed/removed` diff; snapshot written after all D1 writes, with only fully written CVEs.
VALIDATE: npx vitest run --project api tests/ingest/kev.tcs-110.test.ts -t "1,800 stored"
SATISFIES: "Compare the downloaded catalog with what is stored and write only new or changed entries ... so a normal run writes tens of rows, not ~1,800."

### T3. Bounded, retried propagation (Step A + Step B)
Id-only match SELECT, doc reads by PK, `db.batch()` in `write_chunk` chunks, budget, every D1 call in `withD1Retry`, `advisory_after` watermark rules.
VALIDATE: npx vitest run --project api tests/ingest/kev.tcs-110.test.ts -t "chunk"
SATISFIES: "The propagation of the exploited flag to stored advisories uses the same bounded batches." and "(D1 batch() with a fixed chunk size)"

### T4. Run ends ok after a retried chunk; fails cleanly after the last retry
No change to throw semantics beyond the retry: a run that exhausts retries throws the overload error, leaves the snapshot unwritten for unfinished CVEs.
VALIDATE: npx vitest run --project api tests/ingest/kev.tcs-110.test.ts -t "retried"
SATISFIES: "A run that still fails records last_error and the next scheduled run tries again."

### T5. Status write retried in the registry
`MARK_OK`/`MARK_FAILED` through `withD1Retry` with the source's knobs.
VALIDATE: npx vitest run --project api tests/ingest/registry-status-retry.tcs-110.test.ts
SATISFIES: "Find out why kev had no run for 3 days after 2026-12-08 (other sources ran) and fix that cause." and "Nothing may stop the source from being scheduled."

### T6. PR body states the cause
Copy the "Cause of no run for 3 days" section and the ASSUMPTIONS into the PR body, with the 21:10Z status evidence.
VALIDATE: gh pr view <n> -R Fortunian/tocsin --json body -q .body | grep -c "status write"
SATISFIES: "State the cause in the PR body."

### T7. Regression and typecheck
VALIDATE: npm run typecheck && npm test
SATISFIES: "A ticket is done when its acceptance tests fail before the change and pass after it." (repo verification contract)

```pr-body-requires
## Cause of the 3-day gap <- T6 (ticket: "State the cause in the PR body.")
## ASSUMPTIONS <- plan ASSUMPTIONS section
```

## Failure modes

(No path under bin/ or worker/ changes; this section covers the retry rule because it gates retries.)
- Decision rule (`isD1Overload`). Retry: `D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.` (source: live /v1/status); `Error: D1 DB is overloaded. Requests queued for too long.` (source: assumed); `Too many resources consumed within a 10 second window` without prefix (source: assumed). No retry: `D1_ERROR: UNIQUE constraint failed: advisories.id`; `D1_ERROR: no such table: advisories`; `D1_ERROR: too many SQL variables`; `KEV feed HTTP 500`; `D1_ERROR: overloaded` near miss without "D1 DB is" (source: assumed); a non-Error thrown string `"timeout"`. Test: tests/ingest/d1-retry.tcs-110.test.ts asserts every case.
- Exit paths: ok (snapshot written, `advisory_after` moved, budget spent); thrown after last retry (no snapshot write for unfinished CVEs; rows already written stay, idempotent); fetch/format error (nothing written). Test: kev.tcs-110 cases 4, 6 and tcs-7 HTTP/format cases.
- Writer/reader round-trip: `kev:state` is written and read only by `src/ingest/kev.ts`. Test: case 1 (written then read by run 2) and case 10.
- Alert or freeze blast radius: n/a, no new alert or freeze.
- Defaults in prod: the five knob fallbacks above; prod `config_json` is not changed.
- Status evidence: `last_ok_at` on /v1/status after deploy.

## Iron laws that apply

- Additive schema: no migration. Indexes: Step B uses existing `idx_advisories_exploited_cursor`, doc reads use the PK, Step A uses `idx_advisories_cve_primary`; EXPLAIN in case 11 and tcs-7. No correlated subquery added (the existing `NEXT_CURSOR` subquery in `KEV_SQL.update` is a `MAX` over the cursor index, unchanged).
- Retention: no new table. `kev:state` is one overwritten KV value.
- DB-driven config: 5 knobs in `sources.config_json` with documented fallbacks. No new literal limit without a knob; `90` IN-list size is D1's bound-parameter limit (platform constant, existing).
- Dedup before spend: the KEV feed is a free public download, one fetch per run as today. No metered call.
- No LLM, no UI, no De-AI surface, no secrets. RLS: n/a (D1).
- Scalable tests: KEV goes through the existing fake seam; fetch spy refuses real calls; each file uses its own CVE range.
- Build resources: run one heavy check at a time.

## Performance (BH-6946 / at scale)

- Tables read: `advisories` (~130k rows today, plan ~250k in 12 months). KV `kev:state` (1 key, ~70 KB).
- Steady-state statements per run: 1 match SELECT (0 when nothing is added), 1 Step B SELECT (`LIMIT late_scan_rows`), 0-1 doc SELECT, 0-1 batch. Before: 21 SELECTs + up to 6 batches of 90. First run after deploy: 1 `MAX(cursor)` + 21 id-only SELECTs + up to 500 updates in 20 batches of 25.
- Reads run in sequence on purpose: each depends on the previous result, and spacing D1 calls is the goal.
- Every query bounded: IN-list 90, Step B `LIMIT`, doc reads by id chunk, budget 500.

## Tables looked at

- none: this plan adds no table. Looked at for the catalog snapshot: `advisories` (many KEV CVEs have no advisory, so it cannot hold the catalog); `advisory_cves` (CVE ids per advisory, same gap); `sources.config_json` (operator knobs only); a new `kev_catalog` D1 table (rejected: ~1,825 D1 writes on first fill, a migration and a retention entry, for a value KV holds in one write).

## Changed symbols

- function `kev.run` (src/ingest/kev.ts): diff against stored snapshot, Step A/B, budgeted chunked retried writes. callers: left alone: `runIngesters` and tests call it with the same signature.
- format `KEV_SQL.match`: selects `id, cve_primary` (no `doc_json`); same WHERE and index. New `KEV_SQL.late`, `KEV_SQL.docs`, `KEV_SQL.maxCursor`.
- format KV key `kev:state` (new, v1 JSON above).
- function `kevEntries` (new); `kevCves` unchanged.
- function `isD1Overload`, `withD1Retry` (new, src/ingest/d1-retry.ts).
- function `runIngesters` (src/ingest/registry.ts): status writes retried. callers: left alone: same signature and outcomes.

## Sibling claims (not touched)

- TCS-111 claims the cron entry file, `wrangler.toml`, the status route, `docs/API.md`, `site/docs.generated.ts`, launch-check scripts and tests. This plan edits none of them: the fix lives in the kev ingester and the registry.
- TCS-109 claims migration 0034, `docs/RETENTION.md`, the migrations list test and node-runtime files. This plan adds no migration and no table, so it needs none of them.

## ASSUMPTIONS

- "what is stored": the ticket does not say where the catalog is stored. Assumed a KV snapshot (`kev:state`), because a D1 table would itself cost ~1,825 D1 writes on first fill and needs a migration that collides with a sibling build. Other reading: a `kev_catalog` D1 table with `cve_id` PK, filled in chunks.
- "changed entries": a changed KEV entry (for example `knownRansomwareCampaignUse`) does not change any stored advisory field, so a change updates the snapshot only and writes no D1 row. Other reading: re-write the kev source link on every matching advisory.
- Late advisories (an advisory ingested after its CVE is in KEV) are not named in the ticket. Today every run re-checks every CVE, so this case works now; Step B keeps it working with a bounded cursor scan. Other reading: drop it (smaller diff, but new OSV/Debian advisories for old KEV CVEs would stop getting `exploited`).
- Cause of the 3-day gap: kev ran each tick, and its `MARK_FAILED` write hit the same overload and was swallowed. Evidence: the 21:10Z tick lost the status writes of kev and the 4 sources after it, and kept those of the sources 10 s later. Not proven from worker logs (no log access from this box). Other reading: the worker was killed during kev; the retried status write and the smaller burst fix that too.
- Retry knobs are keys of each source's `config_json` with code fallbacks, not settings rows, to match `max_updates_per_run` and to need no migration.
- Default backoff 2 s / 4 s / 8 s (14 s total) is longer than D1's 10-second window named in the error.


## System invariants

(a) Cross-run state: `kev:state` in KV. Every value in it is safe to lose: an empty snapshot makes every CVE `added`, and `KEV_SQL.update` has `AND exploited = 0`, so the re-run is a set of no-op UPDATEs at most, capped by the budget and chunked. `advisory_after` lost: reset to `MAX(cursor)`, and older unflagged advisories are still caught by Step A for any CVE re-added. A D1 table with a natural key was looked at and rejected (Tables looked at).
(b) Side effects: the only external effects are D1 UPDATEs and one KV put. Order: D1 writes, then KV put. A CVE is in the snapshot only when all its hits are written, so "stamped done without the flag" cannot happen. A KV put that fails after the writes makes the next run redo no-op work only.
(c) Negative list for the classifiers: `isD1Overload` (table above). The snapshot diff must NOT treat as new: a CVE already in the snapshot with the same fp; a lowercase or malformed id (dropped by the existing `CVE` regex, as today); a duplicate entry for one CVE. Tests 1, 2, tcs-7 near-miss case.
(d) Neighbors: the */10 cron runs sources one after another in one call; a kev retry wait (max 14 s per chunk) delays later sources in that tick but frees D1's window for them, which is the point. Webhook enqueue reads `exploited_at`/`cursor`; values are written exactly as today. epss also writes `advisories.doc_json` in the same tick; both use idempotent per-row UPDATEs, no lock. The retry on status writes runs for every source; a healthy write is 1 call as today.

## Requirements coverage

| Ticket words | Task | File | Test |
|---|---|---|---|
| "must not write the full catalog in one burst ... write only new or changed entries" | T2 | src/ingest/kev.ts | kev.tcs-110 case 1, 2 |
| "in bounded batches (D1 batch() with a fixed chunk size)" | T3 | src/ingest/kev.ts | kev.tcs-110 case 3 |
| "a normal run writes tens of rows, not ~1,800" / "with 1,800 stored entries and a catalog that adds 8, the run performs writes for 8 entries only" | T2, T3 | src/ingest/kev.ts | kev.tcs-110 case 1 |
| "A D1 overload error on one chunk is retried with backoff inside the run" / "a D1 error on the first attempt of a chunk is retried and the run ends ok" | T1, T4 | src/ingest/d1-retry.ts, src/ingest/kev.ts | kev.tcs-110 case 4, d1-retry.tcs-110 |
| "A run that still fails records last_error and the next scheduled run tries again" / "a run that fails on every retry leaves last_error set, and the next scheduled run executes" | T4, T5 | src/ingest/kev.ts, src/ingest/registry.ts | kev.tcs-110 case 6, registry-status-retry.tcs-110 case 2 |
| "Nothing may stop the source from being scheduled" (negative) | T5 | src/ingest/registry.ts | registry-status-retry.tcs-110 cases 2, 3 |
| "Find out why kev had no run for 3 days ... fix that cause. State the cause in the PR body." | T5, T6 | src/ingest/registry.ts, PR body | registry-status-retry.tcs-110 case 1 |
| "The propagation of the exploited flag ... uses the same bounded batches" | T3 | src/ingest/kev.ts | kev.tcs-110 cases 3, 7, 8 |
| "kev.last_ok_at ... less than 24 h old", "POST /v1/check marks ... CVE-2026-147577 ... exploited: true" | after deploy | n/a | [NOTE] not verified here: prod probe after deploy |
| Out of scope: "The Node runtime source and scripts/launch-check.sh" (negative) | none | not touched | n/a |

## Acceptance tests

`tests/ingest/kev.tcs-110.test.ts` (vitest, `@cloudflare/vitest-pool-workers`, KEV fake from tests/ingest/enrich-fake.tcs-7.ts, 0 real network calls, unique CVE range `CVE-2026-9100xx`+ so it shares no data with other files):
1. "1,800 stored + 8 added writes for 8 entries only": run 1 with a 1,800-CVE feed (stores the snapshot). Seed 8 advisories (exploited 0) for 8 new CVEs and 5 advisories already exploited for old CVEs. Run 2 with the 1,808-CVE feed through the counting D1 wrapper. Assert: exactly 8 UPDATE statements sent, `upserted 8`, at most 1 IN-list match SELECT, 0 UPDATEs for the 1,800 old CVEs, the 8 rows have `exploited 1` and `exploited_at` set, and `kev:state.entries` has 1,808 keys.
2. "a changed entry writes no advisory": same catalog with one entry's `dateAdded` changed: 0 UPDATEs, snapshot fp for that CVE updated.
3. "writes go in chunks of write_chunk": `write_chunk 3`, 8 new hits: `db.batch` called with sizes [3,3,2].
4. "a D1 overload on the first attempt of a chunk is retried and the run ends ok": wrapper throws `D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.` on the first `batch` call only. Assert run resolves, `errors []`, all hits flagged, recorded sleeps `[retry_base_ms]`.
5. "a non-overload D1 error is not retried": wrapper throws `D1_ERROR: UNIQUE constraint failed` once; run throws, 1 batch call, no sleep.
6. "a run that fails on every retry throws and the next run flags the rows": every batch throws overload, `retry_attempts 3`: 3 calls, run throws, snapshot lacks the new CVEs; run 2 with a healthy DB flags them and ends ok.
7. "an advisory ingested after its CVE entered KEV is flagged by the late scan": run with feed [X], then seed advisory for X, run again: flagged; a third run writes 0.
8. "budget: a CVE with more hits than the budget is finished over two runs": 3 hits, `max_updates_per_run 2`: run 1 writes 2, deferred 1, CVE not in snapshot; run 2 writes 1.
9. "a removed catalog entry never clears exploited": feed without X after X was flagged: row stays `exploited 1`, X dropped from snapshot.
10. "a bad kev:state value is treated as empty": put `"{"` in KV; run succeeds and rewrites a v1 state.
11. EXPLAIN on 2,000 seeded rows: `KEV_SQL.late` uses `idx_advisories_exploited_cursor`, `KEV_SQL.docs` uses the PK, no full `SCAN advisories`.

`tests/ingest/registry-status-retry.tcs-110.test.ts`:
1. "a status write that hits the overload once is retried and last_run_at is set": registry `{kev: stub ok}`, DB wrapper throws overload on the first `MARK_OK` run. Assert `sources.kev.last_run_at` = the run time.
2. "a run that fails on every retry leaves last_error set, and the next scheduled run executes": stub kev throws the overload error; after `runIngesters`, `last_error` contains `D1 DB is overloaded`; second `runIngesters` with the stub ok: the stub was called a 2nd time, `last_ok_at` set, `last_error` NULL.
3. "a status write that fails every retry is logged and the next source still runs" (two stubs).

`tests/ingest/d1-retry.tcs-110.test.ts`: the decision table under Failure modes, and backoff `[b, 2b, 4b]` for 4 attempts.

After deploy (not runnable here, `[NOTE] not verified here`): `curl -s https://tocsin.sh/v1/status | jq '.sources[] | select(.id=="kev")'` shows `last_ok_at` under 24 h old; `POST /v1/check` marks a stored advisory with a CVE added to KEV on 2026-12-10 (for example CVE-2026-147577) as `exploited: true`.

## QA screens

No UI change. After deploy: `GET https://tocsin.sh/v1/status` (kev row: `last_ok_at` fresh, `last_error` null) and `POST https://tocsin.sh/v1/check` with a package whose advisory carries CVE-2026-147577 (`exploited: true`).

## Design collision check (BH-5791)

Checked 6 listed and 0 derived symbols against main 608b877a454d..608b877a454d and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size

FILES: 3
LINES: 300
DIFF_KB: 40

KIND: bug
SIZE: M
