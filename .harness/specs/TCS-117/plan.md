# Plan: TCS-117 — KEV match query picks the wrong index without stats; sources after kev lose the tick on a D1 overload

Ticket: Fortunian/tocsin#117 (filed 2026-12-12T00:19:07Z, label ai-build, 0 comments). `Needs: #110` is met: PR #115 (TCS-110) is on main as 3f3e8a5.

Already on main? No. `git log origin/main --since=2026-12-12T00:19:07Z` is empty. `KEV_SQL.match` on main still reads `... AND exploited = 0 ORDER BY cve_primary, id`, and `runIngesters` in `src/ingest/registry.ts` has no end-of-tick rerun.

## Spec changes from comments
none

## Evidence gathered during planning (local reproduction)
I built a SQLite 3.45.1 database from `migrations/*.sql` (Python sqlite3), seeded 130,000 advisories, and ran `EXPLAIN QUERY PLAN` on 90 bound CVEs:

| query | no sqlite_stat1 | after ANALYZE |
|---|---|---|
| main `match` (`exploited = 0 ORDER BY cve_primary, id`) | `SEARCH advisories USING INDEX idx_advisories_exploited_cursor (exploited=?)` + `USE TEMP B-TREE FOR ORDER BY` | `idx_advisories_cve_primary` + `USE TEMP B-TREE FOR RIGHT PART OF ORDER BY` |
| `INDEXED BY idx_advisories_cve_primary ... ORDER BY cve_primary, id` | cve index + `USE TEMP B-TREE FOR RIGHT PART OF ORDER BY` | same |
| new `match`: `cve_primary IN (...) AND +exploited = 0`, no ORDER BY | `SEARCH advisories USING INDEX idx_advisories_cve_primary (cve_primary=?)`, no temp B-tree | same |
| main `byIds` (`id IN (...) AND exploited = 0`) | `idx_advisories_exploited_cursor (exploited=?)` (same defect) | — |
| new `byIds` (`+exploited = 0`) | `sqlite_autoindex_advisories_1 (id=?)` | same |

Conclusions: (1) the ticket's defect reproduces; (2) `ORDER BY cve_primary, id` always forces a temp B-tree, because `idx_advisories_cve_primary` orders ties by rowid, not by `id`; the ticket requires "no `USE TEMP B-TREE`", so the order moves to a JS sort of the at most 90-CVE result; (3) `INDEXED BY` would also change the SQL prefix that `tests/ingest/d1-spy.tcs-110.ts` matches (`... FROM advisories WHERE cve_primary IN`), so `+exploited` is the choice that keeps the TCS-110 spy working.

## Scope
1. `KEV_SQL.match` uses `idx_advisories_cve_primary` whatever the planner statistics are: `+exploited = 0` takes the flag out of index choice; the `ORDER BY` leaves the SQL and the rows are sorted in JS by `(cve_primary, id)` (same order as today). `KEV_SQL.byIds` gets the same `+exploited = 0`.
2. Production plan check, once, read-only: `npx wrangler d1 execute tocsin --remote --command "<EXPLAIN QUERY PLAN ...>"` and `SELECT tbl, idx, stat FROM sqlite_stat1 WHERE tbl = 'advisories'`. The PR body states the output, or states that it could not be read and why (no token on this box, or D1 refuses `sqlite_stat1`). No write of any kind to production.
3. `runIngesters`: a source whose run failed ONLY with the D1 overload error runs again once at the end of the same tick, after every other source finished. Any other error: no rerun.

## Files to touch
- `src/ingest/kev.ts` — `KEV_SQL.match`, `KEV_SQL.byIds`, sort of the match rows before `flag()`.
- `src/ingest/registry.ts` — `isOverloadOnly`, rerun pass in `runIngesters`, knob reader.
- `tests/ingest/kev.tcs-117.test.ts` — new.
- `tests/cron/status-write.tcs-117.test.ts` — new.
- `tests/cron/status-write.tcs-110.test.ts` — case 5 expectation only (see Tests that must change).

## Verify (run, not edited)
- `npm test`, `npm run typecheck`
- `tests/ingest/kev.tcs-7.test.ts`, `tests/ingest/kev.tcs-110.test.ts`, `tests/cron/warnings.tcs-50.test.ts`, `tests/cron/run.tcs-2.test.ts` (regression risk)

## Sibling claims (not touched)
TCS-111 claims the cron runner and coverage files; TCS-116 claims the OSV ingester files. This plan does not edit `src/cron/run.ts`: the rerun lives inside `runIngesters` in `src/ingest/registry.ts`, so `src/cron/run.ts` keeps calling it unchanged.

## Tasks

### T1 — KEV match and byIds use the right index without stats
In `src/ingest/kev.ts`:
- `match: (n) => \`SELECT id, cve_primary, doc_json FROM advisories WHERE cve_primary IN (?, ...) AND +exploited = 0\`` (prefix unchanged, ORDER BY removed). Comment: `+` keeps `exploited` out of index choice (TCS-117); the order is set in JS so the plan has no temp B-tree.
- `byIds`: `... WHERE id IN (...) AND +exploited = 0`.
- At the match call site: `results.sort((a, b) => (a.cve_primary < b.cve_primary ? -1 : a.cve_primary > b.cve_primary ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))` before `flag(results)`. Byte-order compare, the same as SQLite's default BINARY collation, so the cap deferral order is the same as today.
VALIDATE: npx vitest run tests/ingest/kev.tcs-117.test.ts tests/ingest/kev.tcs-7.test.ts tests/ingest/kev.tcs-110.test.ts
SATISFIES: "Make the KEV match query use `idx_advisories_cve_primary` whatever the planner statistics are ... Prove it with `EXPLAIN QUERY PLAN` at a seeded 130K rows, with and without `sqlite_stat1`."

### T2 — KEV EXPLAIN test at 130K rows
`tests/ingest/kev.tcs-117.test.ts`, one `it` (both phases in one test, so no order dependence):
1. Seed 130,000 rows in ONE statement: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 130000) INSERT INTO advisories (id, cve_primary, ecosystem, component, published_at, modified_at, doc_json, cursor) SELECT 'tcs117_' || i, CASE WHEN i % 3 = 0 THEN NULL ELSE 'CVE-2097-' || (100000 + i) END, 'npm', 'pkg-tcs117', ..., '{}', 2000000000 + i FROM n`. Unique id prefix and cursor range.
2. Precondition: no stats for `advisories` (`SELECT COUNT(*) FROM sqlite_stat1 WHERE tbl = 'advisories'` = 0, or the table does not exist; a read that D1 refuses is treated as "no table" and logged in the test name).
3. EXPLAIN `KEV_SQL.match(90)` and `KEV_SQL.byIds(90)` with bound values: match plan contains `idx_advisories_cve_primary`, does not contain `idx_advisories_exploited_cursor`, does not match `/USE TEMP B-TREE/`, and has no bare `SCAN advisories`. byIds plan contains `sqlite_autoindex_advisories_1` and not `idx_advisories_exploited_cursor`.
4. `ANALYZE`, then the same assertions.
5. A behavior check: seed 2 rows with the same CVE and ids out of rowid order, run `kev.run` with a 1-entry feed and `max_updates_per_run: 1` via the KEV fake; the row with the smaller `id` is flagged and the other is deferred (pins the JS sort = old `ORDER BY cve_primary, id`).
6. `DELETE FROM advisories WHERE id LIKE 'tcs117_%'` at the end.
VALIDATE: npx vitest run tests/ingest/kev.tcs-117.test.ts (fails on main at step 3: the plan names idx_advisories_exploited_cursor)
SATISFIES: Acceptance test 1: "with 130K seeded advisories and no `sqlite_stat1`, `EXPLAIN QUERY PLAN` for the match query names `idx_advisories_cve_primary` and has no `USE TEMP B-TREE`; the same after `ANALYZE`."

### T3 — End-of-tick rerun of an overload-only failure
In `src/ingest/registry.ts`:
- Factor the current loop body (run one source, build its outcome, write its status, log) into `runOne(env, row, ingester, now): Promise<{ outcome; overloadOnly: boolean }>`. The status write and its `withD1Retry` stay exactly as today.
- `overloadOnly` is true when (a) the ingester threw and `isD1Overload(err)` (imported from `./d1-retry`), or (b) the result has `errors.length > 0` and EVERY entry contains the overload text (`isD1Overload(new Error(e))`, or a new exported `isD1OverloadText(s)` in the same file only if it avoids duplication — prefer reusing `isD1Overload`). False for an ok outcome, a skipped source, a config_json parse error, and a mixed error list.
- Pass 1: as today, in `ENABLED_SOURCES_SQL` order. Collect the rows with `overloadOnly`.
- Pass 2 (after the loop): for each collected row, in the same order, if its knob `d1_overload_reruns` ≥ 1, call `runOne` again. Its outcome REPLACES that source's entry in the returned array (one entry per source, same positions), and the log line carries `rerun: 1`. Its status write is the normal MARK_OK / MARK_FAILED, so an ok rerun clears the `last_error` that pass 1 wrote. One rerun at most per source per tick; a rerun that fails again is final for this tick.
- Knob: `d1_overload_reruns` in the row's `sources.config_json`, code fallback `D1_OVERLOAD_RERUNS_DEFAULT = 1` with a comment naming the key (repo iron rule 5). A small reader in registry.ts accepts a non-negative integer (0 disables, values above 1 are read as 1, because the ticket says "once"); a bad value uses the fallback, the same as `statusRetry`. No new table, no migration.
VALIDATE: npx vitest run tests/cron/status-write.tcs-117.test.ts tests/cron/status-write.tcs-110.test.ts tests/cron/warnings.tcs-50.test.ts tests/cron/run.tcs-2.test.ts
SATISFIES: "A source whose run fails only with the D1 overload error is retried once at the end of the same tick, after the other sources finish, inside the existing retry budget. No change for any other error."

### T4 — Rerun tests
`tests/cron/status-write.tcs-117.test.ts` (stub ingesters with unique source ids `zz-tcs117-<n>`, rows inserted in `beforeEach` and deleted in `afterEach`, other sources disabled the same way the TCS-110 file does and restored after; fetch mocked to refuse, 0 network calls):
- A: source A throws `new Error(OVERLOAD_MESSAGE)` on call 1 and returns ok on call 2; source B (sorts after A) is ok. Assert the call order is `A, B, A` (A reruns after B), A's outcome is `ok`, A's `last_error` is NULL and `last_ok_at` = tick time, outcomes array has 2 entries in source order.
- B: source throws `new Error("D1_ERROR: no such table: x")` → called once, ends `failed`.
- C: source returns `errors: ["CVE-1: " + OVERLOAD_MESSAGE, "CVE-2: bad record"]` (mixed) → called once. Same source with all-overload errors → called twice.
- D: source throws the overload error on every call → called exactly 2 times, ends `failed` with the overload text in `last_error`.
- E: `d1_overload_reruns: 0` in its config_json → called once.
- F: a `KevHttpError`-shaped error and a `TypeError` → called once each (near misses).
VALIDATE: npx vitest run tests/cron/status-write.tcs-117.test.ts (A, C-all-overload and D fail on main: the source is called once)
SATISFIES: Acceptance test 2: "a source that throws the overload error on its first run and succeeds on the second is run again at the end of the tick and ends `ok`; a source that throws another error is not run again."

### T5 — TCS-110 case 5 premise update
`tests/cron/status-write.tcs-110.test.ts` case 5: kev fails on every batch, so it now reruns once. Change only `expect(spy.batchSizes).toEqual([3, 3])` to `[3, 3, 3, 3]` (2 attempts in pass 1, 2 in the rerun). Every other assertion stays. Case 6 is unchanged (status-write retry, kev ends ok, no rerun).
VALIDATE: npx vitest run tests/cron/status-write.tcs-110.test.ts
SATISFIES: "retried once at the end of the same tick" (the rerun is visible in an existing kev failure test).

### T6 — Production plan, read-only, recorded in the PR body
Run, from the build box, only if `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are present in the build environment:
`npx wrangler d1 execute tocsin --remote --json --command "SELECT tbl, idx, stat FROM sqlite_stat1 WHERE tbl = 'advisories'"` and `--command "EXPLAIN QUERY PLAN SELECT id, cve_primary, doc_json FROM advisories WHERE cve_primary IN ('CVE-2024-3094','CVE-2021-44228') AND exploited = 0 ORDER BY cve_primary, id"` (literal values, the old query form). Both are reads. Paste the output in the PR body section `## Production plan`. If either fails or no token is present, the section says "could not be read: <reason>".
VALIDATE: the PR body has a `## Production plan` section that states whether production has `sqlite_stat1` rows for `advisories`, or that it could not be read and why.
SATISFIES: "Check the production plan once ... and say in the PR body whether production has `sqlite_stat1` rows."

```pr-body-requires
## Production plan <- T6
## ASSUMPTIONS <- plan
TEST-CHANGE: <- T5
```

## Tests that must change
- `tests/cron/status-write.tcs-110.test.ts`: case 5 pins one kev run per tick (`batchSizes` `[3, 3]`); this ticket reruns an overload-only failure once, so it becomes `[3, 3, 3, 3]`.

## Changed symbols
- format `KEV_SQL.match`: `exploited = 0` becomes `+exploited = 0`; the `ORDER BY cve_primary, id` leaves the SQL (sort moves to JS). Prefix unchanged. callers: the one call in `kev.run`, which gains the sort.
- format `KEV_SQL.byIds`: `exploited = 0` becomes `+exploited = 0`.
- function `runIngesters`: adds a second pass that reruns overload-only failures once; the returned array keeps one entry per source, with the rerun outcome in place of the first. callers: left alone: the cron runner and every test caller only read the outcomes; the signature is unchanged.
- function `runOne` (new, internal to registry.ts): one source run + status write + log.
- function `isOverloadOnly` (new, internal to registry.ts).

## Edge cases
- The overloaded source is the last one in order: the rerun follows at once; its own D1 calls still go through `withD1Retry` with the row's knobs, which wait up to 15 s.
- The ingester's persisted progress makes the rerun cheap: kev writes its KV catalog and sweep watermark in a `finally`, so the rerun only probes CVEs not yet done; NVD, OSV and the runtime sources resume from their KV cursors.
- A config_json that does not parse: pass 1 fails with a parse error, which is not overload-only, so no rerun.
- A skipped source (no ingester) is never rerun.
- Pass-1 status write failed (logged `status_write_failed`) and the rerun is ok: the rerun's write sets the right status.
- Rows with the same `cve_primary`: JS sort by `id` gives the same order as the old SQL (BINARY collation = code-unit compare for ASCII ids).

## Iron laws that apply
- Additive-only schema: no migration in this ticket. No new table, so no RLS, index or retention rule is owed.
- Indexes and EXPLAIN: T2 proves the hot KEV query at 130K seeded rows, with and without stats.
- DB-driven config: the rerun count is the `d1_overload_reruns` key of the existing `sources.config_json` row, with a documented code fallback.
- Dedup before spend: the rerun calls the same ingester, which reads its persisted cursor or KV snapshot first. NVD is the one rate-limited source; an NVD rerun happens only after an overload-only failure, at most once per tick, and resumes from its cursor.
- No UI, no LLM, no De-AI surface, no sortable tables or cards. No vendor seam is touched; tests use the existing KEV fake and stub ingesters.
- Performance at scale: `advisories` is about 130K rows now and is expected past 300K in 12 months; T1 makes the match and byIds reads index seeks over at most 90 keys per statement. `sources` is a fixed set of about 10 rows. Reads are sequential by design (D1 overload budget); no new parallel read.
- Build discipline rules that bite: per-ticket test files (T2, T4); one existing test changed with a TEST-CHANGE line (T5); no backgrounded suites; no production write (T6 is two reads).

## ASSUMPTIONS
- "inside the existing retry budget": read as no new wait loop and no new sleep. The rerun is one more `ingester.run`, whose D1 calls use the row's existing `d1_retry_attempts` and `d1_retry_base_ms`. Under the other reading (the rerun consumes the remaining `withD1Retry` attempts of the failed call) I would thread a shared attempt counter through `withD1Retry`, which is a larger change to every ingester.
- "retried once": a knob `d1_overload_reruns` (fallback 1, 0 disables, values above 1 capped at 1) instead of a bare literal, to meet the repo's iron rule 5 and the hardcoded-knob review class.
- "fails only with the D1 overload error": an overload thrown out of the run, OR a record-error list whose every entry carries the overload text. A mixed list is not rerun. Under the narrower reading (thrown only) the C-all-overload case would be dropped.
- `+exploited = 0` instead of `INDEXED BY`: both give the cve index; `+exploited` keeps the SQL prefix that the TCS-110 spy matches and does not error if the index is ever renamed. Under `INDEXED BY` I would also edit `tests/ingest/d1-spy.tcs-110.ts`.
- The ORDER BY moves to JS: the ticket requires no `USE TEMP B-TREE`, and `ORDER BY cve_primary, id` always needs one on this index (evidence table above).
- `KEV_SQL.byIds` gets the same fix: it shows the same wrong index without stats (evidence table). It is one character and in the same file. Under the narrow reading I would leave byIds alone.
- The rerun replaces the source's outcome in the returned array rather than adding a second entry, so callers that read `[0]` or map by source still see one row per source.

## System invariants
(a) Cross-run state: none new. The rerun decision is per tick and in memory. Progress state stays where it is (KV cursors and the kev snapshot, `sources` status columns).
(b) Side effects: the status write order is unchanged: pass 1 writes the honest failure; the rerun writes its own result after it ends. A crash between the two leaves the failure recorded, never a false ok. An ok status is only written after an ingester run returned ok.
(c) Negative list (must NOT rerun): a non-overload D1 error (`no such table`, `SQLITE_CONSTRAINT`), a `KevHttpError`, a `TypeError`, a config parse error, a mixed record-error list, an ok run with warnings, a skipped source, a source with `d1_overload_reruns: 0`, a second overload in the rerun. T4 covers each.
(d) Neighbors: The cron runner calls `runIngesters` once per scheduled tick and runs other lanes after it; the rerun adds at most one more run per overloaded source to that tick (worst case all 10 sources, each resumes from its cursor). No lock or queue is touched. The `withD1Retry` helper is unchanged. The feed and delivery queue read `advisories` by cursor and are not affected by the SQL change.

## Requirements coverage
| ticket words | task | file | test |
|---|---|---|---|
| "Make the KEV match query use `idx_advisories_cve_primary` whatever the planner statistics are" | T1 | `src/ingest/kev.ts` | `tests/ingest/kev.tcs-117.test.ts` steps 3-4 |
| "Prove it with `EXPLAIN QUERY PLAN` at a seeded 130K rows, with and without `sqlite_stat1`" / "has no `USE TEMP B-TREE`; the same after `ANALYZE`" | T2 | `tests/ingest/kev.tcs-117.test.ts` | same file, both phases |
| "Check the production plan once ... say in the PR body whether production has `sqlite_stat1` rows" | T6 | PR body | PR body `## Production plan` section |
| "A source whose run fails only with the D1 overload error is retried once at the end of the same tick, after the other sources finish" | T3 | `src/ingest/registry.ts` | `tests/cron/status-write.tcs-117.test.ts` A, C, D |
| "inside the existing retry budget" | T3 | `src/ingest/registry.ts` | D (exactly 2 calls) |
| "No change for any other error" (negative) | T3 | `src/ingest/registry.ts` | B, C-mixed, F, E |
| "a source that throws the overload error on its first run and succeeds on the second ... ends `ok`" | T4 | `tests/cron/status-write.tcs-117.test.ts` | A |
| "a source that throws another error is not run again" | T4 | same | B, F |
| Out of scope: "The KV snapshot design of #110 and `scripts/launch-check.sh` (#111)" (negative) | — | not touched | diff names neither |

## Acceptance tests
- `tests/ingest/kev.tcs-117.test.ts`: 130,000 seeded rows; with no `sqlite_stat1` rows for `advisories`, the match plan names `idx_advisories_cve_primary`, not `idx_advisories_exploited_cursor`, no `USE TEMP B-TREE`, no bare `SCAN advisories`; byIds seeks the primary-key autoindex; the same after `ANALYZE`; same-CVE rows are flagged in `id` order under the cap.
- `tests/cron/status-write.tcs-117.test.ts`: cases A-F above (rerun after the other sources, ends ok; other errors run once; mixed list once; all-overload list twice; persistent overload exactly twice and failed; knob 0 disables).
- `tests/cron/status-write.tcs-110.test.ts` case 5: kev overload on every batch gives `batchSizes` `[3, 3, 3, 3]` and still ends failed with `last_error` set.
Regression risk: `tests/ingest/kev.tcs-7.test.ts`, `tests/ingest/kev.tcs-110.test.ts` (spy prefix, match order), `tests/cron/warnings.tcs-50.test.ts`, `tests/cron/run.tcs-2.test.ts`, every `runIngesters` caller under `tests/ingest/*runtime*`.

## QA screens
None. This is a cron/ingest change with no screen. `https://tocsin.sh/v1/status` (sources' `last_ok_at`) is the place to see the effect after deploy.

## Entry points
no user-facing entry point

## Tables looked at
- none: this plan adds no table

## Design collision check (BH-5791)

Checked 5 listed and 0 derived symbols against main 3f3e8a5e5fa8..3f3e8a5e5fa8 and 1 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 2
LINES: 90
DIFF_KB: 18


## Reproduction
REPRO: npx vitest run tests/ingest/kev.tcs-117.test.ts (on main the no-stats EXPLAIN of KEV_SQL.match names idx_advisories_exploited_cursor with USE TEMP B-TREE FOR ORDER BY; reproduced locally with SQLite 3.45.1 on 130,000 rows built from migrations/*.sql)
OBSERVED: Without sqlite_stat1 the match query reads idx_advisories_exploited_cursor (exploited=?) and sorts in a temp B-tree, about 130K rows per 90-CVE chunk; byIds does the same. A source that meets a D1 overload in the same tick fails and is not run again until the next tick.
EXPECTED: The match query seeks idx_advisories_cve_primary with no temp B-tree, with or without stats; an overload-only failure runs once more at the end of the tick.
ROOT CAUSE: src/ingest/kev.ts:48 (`AND exploited = 0 ORDER BY cve_primary, id` lets the planner choose idx_advisories_exploited_cursor and forces a sort) and src/ingest/registry.ts:68 (runIngesters runs each source once with no rerun of an overload-only failure)
BLAST RADIUS: kev.run (the only caller of KEV_SQL.match and byIds); runIngesters callers: the cron runner (one call) and 20 test files that call runIngesters (found by grep; CodeGraph is not available on this box).

KIND: bug
SIZE: M
