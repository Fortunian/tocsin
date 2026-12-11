# TCS-111 plan: launch-check cov-count reads live coverage, and a red nightly run alerts

Ticket: Fortunian/tocsin#111, "launch-check: cov-count uses frozen backfill counts, and a red nightly run alerts nobody". Filed 2026-12-11T20:46:49Z. Label `ai-build`. 0 comments.

ALREADY ON MAIN: no. `git log origin/main --since=2026-12-11T20:46:49Z` is empty. Main head is 608b877 (TCS-106). `scripts/launch-check.sh` cov-count still reads `.imported` (line 236). `.github/workflows/launch-check.yml` has no alert step.

## Spec changes from comments

none

## Facts found (live reads in this session, 2026-12-11 ~21:10Z)

- `GET https://tocsin.sh/v1/status` coverage: npm imported 7,536, skipped 223,159. Alpine imported 4,721, skipped 70. Pub imported 12, skipped 2. NuGet 1,142 / 823. PyPI 14,025 / 12,515. RubyGems 1,092 / 4,374. These are frozen `backfill` rows (the site status loader (`loadStatus`, lines 170-175)).
- OSV `modified_id.csv` today: npm 234,332 ids, 225,996 of them `MAL-`, 8,336 not `MAL-`. NuGet 2,071 / 786 MAL. PyPI 27,261 / 12,176 MAL. RubyGems 5,609 / 4,368 MAL. crates.io 3,305 / 26 MAL. Alpine 12,031 / 0 MAL.
- So for npm the `MAL-` count is now 225,996, more than the frozen skipped 223,159. The cov-count denominator grows each day with new `MAL-` ids. That is fault 1 for npm, RubyGems, PyPI and NuGet. The numerator `imported` never counts the incremental cron writes. That is fault 1 for every ecosystem.
- Alpine: all 12,031 ids are `ALPINE-CVE-*`. 9,623 of them have `modified` 2026-12-03, and 993 have 2026-11-03. OSV re-touched the Alpine set in bulk. The osv cron reads at most `page_size` 25 x `max_pages` 4 = 100 ids per 10-minute run (code fallbacks, the osv ingester defaults (lines 17-27); prod config may differ). A real Alpine ingest gap is possible. The executor measures it (Task 7).
- The cron (the osv ingester (line 395)) skips only `skip_id_prefixes` (`MAL-`). It does NOT skip withdrawn records, it stores them. The backfill (the backfill import script (lines 168-175), the import route (line 184)) skips `MAL-` and withdrawn records.
- The repo has no alert path today. The harness console alert path is `POST $CONSOLE_URL/api/beat` with `Authorization: Bearer <secret>` and a JSON beat (`kind`, `project`, `akey`, `line`), the same POST as `/root/harness/bin/beat.sh:343-345`.

## Design

1. A new daily cron job computes the live figures and stores one summary in KV (`CURSORS`, key `coverage:live:v1`). It does not run in the request path. It reads:
   - one D1 batch: the osv config row (OSV_CONFIG_SQL) and LIVE_STORED_SQL, a grouped count of distinct bare OSV ids per advisory ecosystem:
     ```sql
     SELECT a.ecosystem, COUNT(DISTINCT CASE WHEN instr(s.source_id, '#') > 0 THEN substr(s.source_id, 1, instr(s.source_id, '#') - 1) ELSE s.source_id END) AS stored
     FROM advisory_sources s JOIN advisories a ON a.id = s.advisory_id
     WHERE s.source = 'osv' GROUP BY a.ecosystem
     ```
     The bare id is the part before `#` (osvSourceId, osv ingester). `advisories.ecosystem` is the base name (normalizeOsv, osv.ts:250), and the cross-source merge stays inside one ecosystem and component (`findByCve` in the upsert module). One OSV record with many Debian release docs is counted 1 time. This is the same unit as the backfill `imported` (records) and the CSV (ids).
   - per enabled OSV ecosystem, in parallel (Promise.allSettled): a streamed read of `<csv_base>/<eco>/modified_id.csv`. It counts the ids that start with one of `skip_id_prefixes`. Memory is O(1): no id is kept.
   - KV: one get (the previous summary), one put.
   KV value: `{"v":1,"at":"<iso>","ecosystems":{"<eco>":{"stored":<n>,"prefix_skipped":<n|null>,"at":"<iso>"}}}`.
   If the CSV read of one ecosystem fails, that ecosystem keeps its previous `prefix_skipped` and its own older `at`. The other ecosystems are written. Then the job rejects, so the cron run is marked failed. If the D1 read fails, nothing is written and the job rejects.
2. The job has its own cron trigger `53 5 * * *` (05:53Z, before the 06:17Z launch-check). Reason for a separate trigger: the `41 4 * * *` path is called by 5 existing retention tests through `runCron`. A CSV read there would make those tests call OSV or fail.
3. `GET /v1/status` (src/routes/status.ts) reads the KV summary in parallel with the two existing reads. It adds 3 fields to each coverage row: `live_stored`, `live_skipped`, `live_at`.
   - OSV rows: `live_stored` = summary `stored` (0 when the grouped read ran and found none). `live_skipped` = `max(skipped, prefix_skipped)`, where `skipped` is the backfill figure already in the row. `live_at` = the ecosystem's `at`.
   - No summary, or the ecosystem is not in it: all 3 fields are `null`. Runtime rows: all 3 `null`.
   - Why `max(backfill skipped, live prefix count)`: the ids the backfill skipped (withdrawn and `MAL-`) stay in OSV's CSV, so the live skipped count is at least the backfill figure. Every live `MAL-` id is skipped by both paths, so it is at least the live prefix count. For an ecosystem with no `MAL-` ids (Alpine, Debian, Pub, Hex) the value is the exact backfill count of withdrawn ids. This keeps the TCS-91 rule (Pub 12 of 14 with 2 withdrawn) true. For a `MAL-`-heavy ecosystem the value can be low by the withdrawn ids the backfill skipped, so the check errs toward FAIL, never toward a false pass. See ASSUMPTIONS A1.
4. `scripts/launch-check.sh` cov-count reads `live_stored` and `live_skipped`. `want = osv ids - live_skipped`. Same `COV_MIN_PCT` (90) and same `COV_SMALL_IDS` (50) rule. A null live figure is a FAIL for that ecosystem ("no live count in /v1/status"), never a 0 (D11). The per-ecosystem line prints the live and the backfill numbers.
5. Alert: a new script `scripts/launch-check-alert.sh` holds the decision, so the test can run it. The workflow tees the check output to a file, restores the previous failure state from the Actions cache, runs the alert script on a scheduled run (pass or fail), and saves the new state.
   - The state is the sorted FAIL lines with every digit run replaced by `N`. "npm 7536 of 11160" and "npm 7536 of 11170" are the same state. A new check or a new ecosystem in a FAIL line is a new state. See ASSUMPTIONS A3.
   - No FAIL line: the state is cleared, and no alert goes out.
   - Same state as the previous run: no alert ("alert: skipped").
   - New state: one POST of a beat `{"kind":"fleet_alert","project":"tocsin","akey":"launch-check:tocsin:<first 12 hex of sha256(state)>","line":"tocsin launch-check FAIL (<run url>): <FAIL lines joined with ' | ', cut to 1500 chars>"}`. The new state is written only after a 2xx answer, so a failed send is tried again on the next run.
   - The URL is the repo variable `HARNESS_CONSOLE_URL`. The bearer is the repo secret `HARNESS_ALERT_TOKEN`. If either is unset, the step prints one `::error::` line and exits 1. The run is red already. The PR body names the operator step.

## Files to touch

- `src/cron/osv-live-coverage.ts` (new): `LIVE_COVERAGE_KEY`, `LIVE_STORED_SQL`, `countPrefixIds(fetchFn, base, eco, prefixes)`, `runLiveCoverage(env, now, fetchFn)`, `readLiveCoverage(kv)`, type `LiveCoverage`.
- `src/cron/run.ts`: `LIVE_COVERAGE_CRON = "53 5 * * *"` and its branch in `runCron`.
- `wrangler.toml`: add `"53 5 * * *"` to `[triggers] crons`, and its comment.
- `src/routes/status.ts`: read the summary in the existing Promise.all and merge the 3 fields into `coverage`.
- `scripts/launch-check.sh`: cov-count reads the live figures; header comment updated.
- `scripts/launch-check-alert.sh` (new): the dedup and send decision.
- `.github/workflows/launch-check.yml`: tee output, cache restore, alert step, cache save, header comment.
- `docs/API.md`: edit the existing `coverage` sentence (line 90) to name the 3 fields. No new line.
- `site/docs.generated.ts`: regenerated by `npm run gen:docs` from docs/API.md.
- `docs/BACKFILL.md`: edit the cov-count sentence (lines 101-102) so it says the check reads the live figures.
- `tests/cron/osv-live-coverage.tcs-111.test.ts` (new).
- `tests/routes/status-live-coverage.tcs-111.test.ts` (new).
- `tests/launch/launch-check.tcs-111.test.ts` (new).
- `tests/launch/launch-check-alert.tcs-111.test.ts` (new).
- `tests/routes/status-coverage.tcs-32.test.ts` (change, see below).
- `tests/launch/launch-check.tcs-91.test.ts` (change, see below).
- `tests/launch/launch-coverage.tcs-32.test.ts` (change, see below).

## Tests that must change

- `tests/routes/status-coverage.tcs-32.test.ts`: its `toEqual` pins the full coverage row shape; this ticket adds `live_stored`, `live_skipped`, `live_at` (null with no summary) to every row.
- `tests/launch/launch-check.tcs-91.test.ts`: it expects cov-count to pass from the backfill `imported` and `skipped`; this ticket makes cov-count read `live_stored`/`live_skipped`, so the test seeds the KV summary (`coverage:live:v1`) that matches its backfill world. Its assertions on the Pub numbers stay.
- `tests/launch/launch-coverage.tcs-32.test.ts`: same premise for `ok cov-count` and `FAIL cov-count: .*npm 3 of 12`; the test seeds the KV summary with the stored count of its world. The expected numbers stay.

## Verify (run, not edited)

- `npm run typecheck`
- `npm test` (all projects)
- `npm run gen:docs -- --check`
- `bash -n scripts/launch-check.sh scripts/launch-check-alert.sh`
- `tests/launch/launch-check.tcs-14.test.ts` (runs without COVERAGE_CHECK; must stay 5 of 5)
- `tests/cron/deliveries-retention.tcs-11.test.ts`, `tests/cron/send-counters-retention.tcs-83.test.ts`, `tests/cron/action-reports-retention.tcs-101.test.ts`, `tests/social/retention.tcs-106.test.ts`, `tests/cron/failed-kept.tcs-82.test.ts` (runCron routing; must stay green)

## Tasks

### T1. Live coverage job (src/cron/osv-live-coverage.ts)
Write the module from Design 1. `countPrefixIds` streams the body through TextDecoderStream, splits lines, skips blank lines, takes the id after the first comma, and counts ids that start with a prefix. A non-2xx answer or no body throws (the error names the URL and status). `runLiveCoverage` runs the D1 batch first, then the CSV reads in parallel, then merges with the previous summary and puts it. It logs one JSON line `{"lane":"live-coverage","read":<advisory_sources rows grouped>,"ecosystems":<n>,"csv_failed":[...]}` (a scheduled job reports what it read and wrote). It rejects when a CSV read failed, after the put.
VALIDATE: `npx vitest run --project api tests/cron/osv-live-coverage.tcs-111.test.ts` passes.
SATISFIES: "`/v1/status` coverage reports, per ecosystem, a live count of stored advisories (backfill plus incremental ingest) and a live skipped count (withdrawn, MAL-)".

### T2. Cron trigger (src/cron/run.ts, wrangler.toml)
Add `LIVE_COVERAGE_CRON = "53 5 * * *"`. In `runCron`, that cron calls `runLiveCoverage(env, new Date(), fetch)` and returns. Add the string to `wrangler.toml` crons with a comment.
VALIDATE: `npx vitest run --project api tests/cron/osv-live-coverage.tcs-111.test.ts -t "runCron"` passes, and `grep -c '53 5 \* \* \*' wrangler.toml` prints 1.
SATISFIES: "a live count of stored advisories (backfill plus incremental ingest)" (the figures refresh each day before the nightly check).

### T3. /v1/status fields (src/routes/status.ts)
Add `readLiveCoverage(c.env.CURSORS)` as the third item of the existing Promise.all. A KV error is logged and reads as no summary (the fields are null; the status route does not 500). Merge per Design 3. No change to the `loadStatus` loader and no new D1 statement.
VALIDATE: `npx vitest run --project api tests/routes/status-live-coverage.tcs-111.test.ts tests/routes/status-coverage.tcs-32.test.ts` passes.
SATISFIES: "`/v1/status` coverage reports, per ecosystem, a live count ... and a live skipped count ..., beside the backfill figures".

### T4. cov-count reads the live figures (scripts/launch-check.sh)
Line 236: emit `ecosystem, live_stored, live_skipped, imported` (empty for null). Empty live figure: `short+=("$eco (no live count in /v1/status)")`. `want = osv - live_skipped`, floor 0 as today. Line format: `cov-count: <eco> <stored> of <want> (<osv> OSV ids, <skipped> skipped, backfill <imported>, needs <all|N%>)`. Short entry: `<eco> <stored> of <want> (backfill <imported>)`. Update the header comment of cov-count.
VALIDATE: `npx vitest run --project launch tests/launch/launch-check.tcs-111.test.ts tests/launch/launch-check.tcs-91.test.ts tests/launch/launch-coverage.tcs-32.test.ts` passes.
SATISFIES: "`cov-count` in `scripts/launch-check.sh` uses the live figures: `stored / (osv ids - skipped)`, same 90 percent threshold, same rule for ecosystems under 50 ids."

### T5. Alert script (scripts/launch-check-alert.sh)
Usage: `launch-check-alert.sh <check-output-file> <state-file>`. Env: `HARNESS_CONSOLE_URL`, `HARNESS_ALERT_TOKEN`, optional `RUN_URL`. Behavior per Design 5. Prints one line: `alert: none (no FAIL lines)`, `alert: skipped (same FAIL lines as the previous run)`, `alert: sent (<n> FAIL lines)`, or `::error::alert: not sent: <reason>` with exit 1. Builds the JSON with `jq -n`. Uses `curl -sS --max-time 15` and reads the status code.
VALIDATE: `npx vitest run --project launch tests/launch/launch-check-alert.tcs-111.test.ts` passes.
SATISFIES: "send one alert with the FAIL lines through the alert channel the repo already has (the harness console alert path; do not build a second channel). Send one alert per new failure state, not one per night for the same FAIL lines."

### T6. Workflow (.github/workflows/launch-check.yml)
- `permissions: contents: read, actions: write`.
- Check step: `id: check`, `shell: bash`, `bash scripts/launch-check.sh | tee "$RUNNER_TEMP/launch-check.out"` (bash shell runs with pipefail, so the step keeps the check's exit code).
- `actions/cache/restore@v4` before the check: `if: github.event_name == 'schedule'`, path `.launch-check-state`, key `launch-check-state-${{ github.run_id }}`, restore-keys `launch-check-state-`.
- Alert step: `if: always() && github.event_name == 'schedule'`, runs `bash scripts/launch-check-alert.sh "$RUNNER_TEMP/launch-check.out" .launch-check-state/fail-state.txt` with env `HARNESS_CONSOLE_URL: ${{ vars.HARNESS_CONSOLE_URL }}`, `HARNESS_ALERT_TOKEN: ${{ secrets.HARNESS_ALERT_TOKEN }}`, `RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}`.
- `actions/cache/save@v4`: `if: always() && github.event_name == 'schedule'`, same path, key `launch-check-state-${{ github.run_id }}`.
- Header comment names the variable, the secret and the dedup rule.
VALIDATE: `npx vitest run --project launch tests/launch/launch-check-alert.tcs-111.test.ts -t "workflow"` passes (it parses the YAML with the `yaml` package).
SATISFIES: "`.github/workflows/launch-check.yml`: when the scheduled run fails, send one alert with the FAIL lines".

### T7. Gap report in the PR body (no code)
Measure each OSV ecosystem: stored (distinct bare ids, LIVE_STORED_SQL), OSV ids, live skipped. Source of stored: a read-only `npx wrangler d1 execute DB --remote --command "<LIVE_STORED_SQL>"` if this box has Cloudflare read access; otherwise mark it `[NOTE] not verified here: prod stored counts` and state that the first 05:53Z run after deploy fills `/v1/status`. For each ecosystem under 90 percent: the count, 5 missing ids (CSV ids not in `advisory_sources`, by `SELECT source_id FROM advisory_sources WHERE source='osv' AND source_id IN (...)` on 50 sampled ids), and the cause: incremental OSV ingest (cron backlog: the 2026-12-03 bulk `modified` of 9,623 Alpine ids against 100 ids per run) or skip accounting. Explain the Alpine jump from under 5,300 ids (2026-10-24) to 10,572 (2026-11-04) from OSV's own record (the `published`/`modified` dates of the `ALPINE-CVE-*` ids, and the osv.dev Alpine converter history). Do not lower the threshold.
VALIDATE: the PR body has a `## Coverage gap report` section with one row per OSV ecosystem, or a `[NOTE] not verified here` line for the prod read.
SATISFIES: "If the live figures show a real gap ... Report the gap in the PR body with the count per ecosystem and a sample of 5 missing ids each, and say whether the incremental OSV ingest or the skip accounting causes it. ... explain that jump."

### T8. Docs
Edit docs/API.md line 90 (the `coverage` sentence) to name `live_stored`, `live_skipped`, `live_at` and the 05:53Z refresh. Run `npm run gen:docs`. Edit docs/BACKFILL.md lines 101-102 to say cov-count reads the live figures. No new line at the end of a shared page.
VALIDATE: `npm run gen:docs -- --check` exits 0, and `grep -c live_stored docs/API.md` prints at least 1.
SATISFIES: D5 (no claim about the old behavior stays) for "`cov-count` ... uses the live figures".

## Reproduction

REPRO: `npx vitest run --project launch tests/launch/launch-check.tcs-111.test.ts -t "live stored 190"` (the test of Acceptance 1.1) fails at merge base 608b877.
OBSERVED: `FAIL cov-count: under the threshold (90%, or all under 50 OSV ids): npm 100 of 200`. cov-count reads the frozen backfill `imported`. Prod: 38 nightly runs red from 2026-11-04 to 2026-12-11, last run 48729178248 (conclusion failure), and no alert was sent.
EXPECTED: `ok cov-count` with `npm 190 of 200`; and a scheduled red run sends 1 alert per new failure state.
ROOT CAUSE: scripts/launch-check.sh:236 reads `.imported` and `.skipped` from `/v1/status` coverage, and the site status loader `loadStatus` (lines 170-171) fills those from the `backfill` row, which only the one-time import writes. The cron (the osv ingester (lines 393-437)) writes advisories but no count. Fault 2: .github/workflows/launch-check.yml:20-24 has no step after the check.
BLAST RADIUS: `/v1/status` JSON (src/routes/status.ts) is read by scripts/launch-check.sh and by agents; `/status` HTML (the `/status` page route) and the badge use loadStatus but not the new fields. Callers of `runCron`: the worker scheduled handler and 5 retention tests (untouched path). Tests that pin cov-count: launch-check.tcs-91, launch-coverage.tcs-32.

## Changed symbols

- format `GET /v1/status coverage[]`: adds `live_stored`, `live_skipped`, `live_at` (null when unknown). Existing fields unchanged.
- route `GET /v1/status`: one KV read added in its Promise.all.
- function `runCron`: new branch for `LIVE_COVERAGE_CRON`. callers: left alone: the worker scheduled handler passes every cron through unchanged.
- function `runLiveCoverage` (new), `countPrefixIds` (new), `readLiveCoverage` (new).
- format `KV coverage:live:v1` (new): writer `runLiveCoverage`, reader `readLiveCoverage`.
- verb `scripts/launch-check.sh` cov-count: reads the live fields, new line format.
- verb `scripts/launch-check-alert.sh` (new).
- format `fail-state.txt` (new, Actions cache): writer and reader `scripts/launch-check-alert.sh`.

## Entry points

no user-facing entry point. `/v1/status` is a public JSON API; the change adds fields to its existing `coverage` rows. The `/status` HTML page: no change, because the ticket names only `/v1/status` and the launch check reads only the JSON. Navigation, builders, in-app AI, Connect flows: no change, because tocsin has none of them for this data.

## Tables looked at

- none: this plan adds no table. The summary is one KV value that the job overwrites each day. Looked at: `backfill` (one row per OSV ecosystem; a column add would need a migration, and the migration-list test pins every migration name, which the live sibling TCS-109 edits), `sources` (config, not counts), the per-source ledgers (runtime sources only).

## Performance

- Reads of the job: D1 batch of 2 statements (osv config by PK; LIVE_STORED_SQL). LIVE_STORED_SQL reads the `osv` range of `advisory_sources` by its primary key (source, source_id) and seeks `advisories` by primary key. Rows today: about 230,000 osv source rows (Debian about 190,000 release docs), advisories about 250,000. 12 months: about 350,000 and 400,000. The read runs once a day, returns 1 row per ecosystem (12 today), and costs about 2 x 350,000 rows read per day. It is a full read of the osv slice by design: an exact distinct count needs every row. No per-row correlated subquery.
- CSV reads: 12 today, in parallel; npm is the largest (234,332 lines, about 10 MB), streamed with O(1) memory.
- KV: 1 get, 1 put.
- `/v1/status`: D1 statements unchanged (the loadStatus batch and the social read); 1 KV get runs in parallel with them. Payload grows by 3 fields x 18 rows.
- No list screen, no loading skeleton (JSON API). No `test:perf` script in package.json.
- Dedup before spend: n/a. OSV GCS is free and unmetered; no LLM, mail or NVD call.

## ASSUMPTIONS

- A1. Live skipped. Ambiguous: the ticket wants a live count of withdrawn and `MAL-` ids, but the backfill kept no per-id record of the withdrawn ids it skipped, and the cron stores withdrawn records. Assumed: `live_skipped = max(backfill skipped, live MAL- count in OSV's CSV)`. It is exact for ecosystems with no `MAL-` ids and errs low (toward FAIL) for the others. Other reading: a per-id skip ledger table, filled by a full backfill re-run; that needs a migration, an operator re-run, and about 230,000 rows for npm alone.
- A2. Live stored is refreshed once a day (05:53Z), not per request. Ambiguous: "live". Assumed daily, because an exact distinct count reads the whole osv slice (about 230,000 rows), and iron rule 8 bans unbounded scans in the request path. Other reading: count per `/v1/status` request.
- A3. "Same FAIL lines" compares the lines with digit runs masked. Assumed so, because the coverage FAIL line holds OSV id counts that grow every day; a literal compare would alert every night for the same failure, which the ticket forbids. Other reading: a literal line compare (one alert per night while counts move).
- A4. Alert transport: a direct `POST <HARNESS_CONSOLE_URL>/api/beat` with a `fleet_alert` beat, as `/root/harness/bin/beat.sh` sends. Secret name `HARNESS_ALERT_TOKEN`, variable `HARNESS_CONSOLE_URL`. The operator sets both; until then the alert step fails loudly in the run. Other reading: route through a box-side relay; the repo has none.
- A5. Alerts only for `schedule` runs, as the ticket says "when the scheduled run fails". A manual run sends nothing and does not touch the state.
- A6. A separate cron trigger (`53 5 * * *`) instead of the `41 4 * * *` retention path, so the 5 retention tests do not reach OSV.
- A7. The KV summary has no retention row in the retention doc: it is one key that is overwritten, not a growing table, and that file is claimed by the live sibling TCS-109.

```pr-body-requires
## Coverage gap report <- T7
## Operator steps <- T6 (set repo variable HARNESS_CONSOLE_URL and repo secret HARNESS_ALERT_TOKEN)
TEST-CHANGE: <- Tests that must change (3 lines)
## ASSUMPTIONS <- plan ASSUMPTIONS
```

## Regression risk

- tests/routes/status-coverage.tcs-32.test.ts (row shape), tests/launch/launch-check.tcs-91.test.ts and launch-coverage.tcs-32.test.ts (cov-count), the TCS-14 launch-check suite (5 of 5 path), the 5 retention suites that call runCron, tests/docs and `gen:docs --check` (docs/API.md).

## Build discipline rules that bite

- D1/D2: the job test goes through `runCron`; the cov-count tests run the real script.
- D6: record the unpiped exit codes of `npm test` and `npm run typecheck`.
- D9/D11/D12: a failed CSV read is not a 0; a null live figure is a FAIL; a stale ecosystem keeps its own `at`.
- D5/D8: the docs edit lands with the code; the operator steps and the gap report ride in the PR body.
- D26: the gap report quotes only ids and counts read in the build session.

## Sibling claims (not touched)

- TCS-109 claims src/site/data.ts, docs/RETENTION.md, src/check/run.ts, tests/worker/migrations.tcs-1.test.ts and migrations/0034_node_preannounce_repair.sql. This plan avoids all of them: the live figures merge in src/routes/status.ts, and the plan adds no migration.

## Failure modes

- Decision rule: (1) cov-count pass/fail. Pass side: stored 190 of want 200 (95%, source: assumed fixture of the ticket); stored 180 of 200 (exactly 90%, edge); Pub 12 of 12 under 50 ids (source: live /v1/status Pub skipped 2, OSV 14 ids per TCS-91). Fail side: 150 of 200 (ticket); 179 of 200 (near miss under 90%); Pub 11 of 12 (near miss, needs all); `live_stored` null (absent is not 0); `live_skipped` null. (2) alert decision. Send side: first FAIL state with no state file; a new FAIL check added to an old state; the old FAIL state after a green run (inherited state cleared). Skip side: identical FAIL lines; FAIL lines that differ only in digits (`11160` vs `11170`, source: live run 48729178248 line format); output with only `WARN`/`ok`/`cov-count:` info lines (success lines next to errors); a manual run. Test: launch-check.tcs-111 #1-#5 and launch-check-alert.tcs-111 #1-#9 assert every case.
- Exit paths: the job: success (KV put, resolves); CSV failure (KV put with the previous ecosystem value kept, rejects, cron run marked failed, no counter touched); D1 failure (no put, rejects). The alert script: `none` (state emptied, exit 0), `skipped` (state unchanged, exit 0), `sent` (state replaced, exit 0), POST failure or missing env (state unchanged, exit 1, no counter). Test: osv-live-coverage.tcs-111 #4, #5, #6 and launch-check-alert.tcs-111 #5, #6, #7.
- Writer/reader round-trip: KV `coverage:live:v1` written by `runLiveCoverage`, read by `readLiveCoverage` in `/v1/status`, then read by `scripts/launch-check.sh`. `fail-state.txt` written and read by `scripts/launch-check-alert.sh` through the Actions cache. Test: osv-live-coverage.tcs-111 #6 writes through `runCron`, then status-live-coverage.tcs-111 reads a summary of the same shape (one shared type `LiveCoverage`); launch-check-alert.tcs-111 #2 reads the state #1 wrote.
- Alert or freeze blast radius: one new alert. Worst case on the first scheduled run after merge: 1 alert (one POST per run, at most 1 per day, and none while the FAIL state is unchanged). Scope: the tocsin project only. No freeze. Test: launch-check-alert.tcs-111 #1 asserts exactly 1 POST for a 2-line FAIL state, and #2 asserts 0 POSTs on the next run with the same state.
- Defaults in prod: no new settings row. The new cron `53 5 * * *` runs from the first deploy (needed before the 06:17Z check). `HARNESS_CONSOLE_URL` and `HARNESS_ALERT_TOKEN` are unset until the operator sets them; unset makes the alert step exit 1 with an `::error::` line, so the gap is visible in the run. Test: launch-check-alert.tcs-111 #7.
- Status evidence: `alert: sent (<n> FAIL lines)` prints only after a 2xx from `/api/beat`. `ok cov-count` prints only when every OSV ecosystem has non-null live figures over the threshold. `live_at` is the time of the ecosystem's last successful CSV count. Test: launch-check-alert.tcs-111 #1, #6; launch-check.tcs-111 #3; osv-live-coverage.tcs-111 #4.

## System invariants

(a) Cross-run state: the live summary lives in KV `coverage:live:v1` (one key, overwritten daily; derived data, rebuilt by the next run if lost; a lost key reads as null and the check FAILs, never passes). The alert dedup state lives in the Actions cache (`launch-check-state-<run_id>`, restore by prefix). A lost cache (7-day eviction) means one extra alert, never a lost alert.
(b) Side effects: KV put after both reads; a CSV failure keeps the previous ecosystem value and its old `at`, and the job rejects. The alert POST happens before the state write; the state is written only on a 2xx, so "state saved but no alert sent" cannot happen. A missing URL or token: no POST, no state write, exit 1.
(c) Negatives the alert decision must not trigger on: `WARN status:` lines, `ok` lines, the `cov-count: <eco> ...` info lines, the `launch-check: n of m passed` line, the same FAIL lines with other numbers, a manual (`workflow_dispatch`) run. Tests 2, 3, 5, 8 and 9 of the alert suite pin these.
(d) Neighbors: the new `53 5 * * *` trigger does not share a path with `*/10` ingest, `17 3 1 * *` or `41 4 * * *`; the 5 retention tests keep calling `41 4 * * *` with no CSV read. The job reads the osv config the ingest writes and writes only its own KV key; the ingest cursor key `cursor:osv` is not touched. The launch-check runs at 06:17Z, 24 minutes after the job. Cloudflare allows the 4th cron trigger on this plan.

## Requirements coverage

| Ticket words | Task | File | Test |
|---|---|---|---|
| "`/v1/status` coverage reports, per ecosystem, a live count of stored advisories (backfill plus incremental ingest)" | T1, T2, T3 | src/cron/osv-live-coverage.ts, src/cron/run.ts, src/routes/status.ts | osv-live-coverage.tcs-111 #1, #3, #6; status-live-coverage.tcs-111 #1 |
| "and a live skipped count (withdrawn, MAL-)" | T1, T3 | same | osv-live-coverage.tcs-111 #2; status-live-coverage.tcs-111 #1, #2, #3 |
| "beside the backfill figures" | T3 | src/routes/status.ts | status-live-coverage.tcs-111 #1 (`imported`, `skipped` unchanged); status-coverage.tcs-32 |
| "`cov-count` ... uses the live figures: `stored / (osv ids - skipped)`" | T4 | scripts/launch-check.sh | launch-check.tcs-111 #1, #2, #4 |
| "same 90 percent threshold, same rule for ecosystems under 50 ids" | T4 | scripts/launch-check.sh | launch-check.tcs-111 #4, #5; launch-check.tcs-91 |
| "backfill imported 100, live stored 190, OSV ids 200, skipped 0 passes" | T4 | scripts/launch-check.sh | launch-check.tcs-111 #1 |
| "live stored 150 fails and prints both numbers" | T4 | scripts/launch-check.sh | launch-check.tcs-111 #2 |
| "do not lower the threshold" (negative) | T4 | scripts/launch-check.sh | launch-check.tcs-111 #4 near miss (179 of 200 FAILs at 90) |
| "Report the gap in the PR body with the count per ecosystem and a sample of 5 missing ids each" | T7 | PR body | VALIDATE of T7 |
| "say whether the incremental OSV ingest or the skip accounting causes it" | T7 | PR body | VALIDATE of T7 |
| "Alpine went from under 5,300 ids ... to 10,572 ...; explain that jump" | T7 | PR body | VALIDATE of T7 |
| "when the scheduled run fails, send one alert with the FAIL lines" | T5, T6 | scripts/launch-check-alert.sh, launch-check.yml | launch-check-alert.tcs-111 #1, #9 |
| "through the alert channel the repo already has (the harness console alert path; do not build a second channel)" (negative) | T5 | scripts/launch-check-alert.sh | launch-check-alert.tcs-111 #1 (POST `/api/beat`, `fleet_alert`) |
| "one alert per new failure state, not one per night for the same FAIL lines" (negative) | T5 | scripts/launch-check-alert.sh | launch-check-alert.tcs-111 #2, #3, #4, #5 |
| "the alert step runs on failure and is skipped when the FAIL lines equal those of the previous run" | T5, T6 | both | launch-check-alert.tcs-111 #1, #2, #9 |
| "After deploy: the next scheduled `launch-check` run is green, or its only FAIL lines are a real coverage gap that the PR body documents" | T7 | PR body | post-deploy check, owed (see pr-body-requires) |
| Out of scope: KEV source and Node runtime source (negative) | none | none | no file of src/ingest/kev* or node-runtime* in the diff |

## Acceptance tests

- `tests/launch/launch-check.tcs-111.test.ts` (project `launch`). A local Node HTTP fake serves `/v1/status` (a fixture JSON) and `/<eco>/modified_id.csv`. `TOCSIN_CLI=true`, `COVERAGE_CHECK=1`. Only cov-count lines are asserted.
  1. npm: backfill `imported` 100, `live_stored` 190, CSV 200 ids, `live_skipped` 0 -> `ok cov-count`, and the line `cov-count: npm 190 of 200 (200 OSV ids, 0 skipped, backfill 100, needs 90%)`. (Fails today: the script reads `imported` 100.)
  2. Same with `live_stored` 150 -> `FAIL cov-count:` with `npm 150 of 200 (backfill 100)`.
  3. `live_stored` null -> `FAIL cov-count: ... npm (no live count in /v1/status)`.
  4. Skip math: CSV 1,000 ids of which 800 `MAL-`, `live_skipped` 800, `live_stored` 190 -> pass (190 of 200). Near miss: `live_stored` 179 -> FAIL (179 of 200).
  5. Small ecosystem: Pub CSV 14 ids, `live_skipped` 2, `live_stored` 12 -> pass; `live_stored` 11 -> FAIL `Pub 11 of 12`.
- `tests/launch/launch-check-alert.tcs-111.test.ts` (project `launch`). A local Node HTTP fake records POSTs.
  1. Output with 2 FAIL lines, no state file -> exactly 1 POST to `/api/beat`, header `Authorization: Bearer <token>`, body `kind` `fleet_alert`, `project` `tocsin`, `line` holds both FAIL lines; state file written; prints `alert: sent (2 FAIL lines)`.
  2. Same output again -> 0 POSTs; prints `alert: skipped (same FAIL lines as the previous run)`.
  3. Same FAIL lines with other numbers (`11160` -> `11170`) -> 0 POSTs.
  4. One more FAIL line (a new check) -> 1 POST.
  5. Green output (`launch-check: 5 of 5 passed`, no FAIL) -> 0 POSTs, state emptied; then the 2 FAIL lines again -> 1 POST.
  6. Fake answers 500 -> exit 1, `::error::` line, state file unchanged.
  7. `HARNESS_ALERT_TOKEN` unset -> exit 1, 0 POSTs, state unchanged.
  8. `WARN` and `ok` lines alone are not a failure state.
  9. workflow: parse `.github/workflows/launch-check.yml`; the alert step has `if` containing `always()` and `github.event_name == 'schedule'`, runs `scripts/launch-check-alert.sh`, and its env names `vars.HARNESS_CONSOLE_URL` and `secrets.HARNESS_ALERT_TOKEN`; a cache restore step comes before the check step and a cache save step after the alert step, both with path `.launch-check-state`; the check step tees to the file the alert step reads.
- `tests/cron/osv-live-coverage.tcs-111.test.ts` (project `api`, workers pool). Seeds with unique ids per test. Injected fake fetch; 0 network calls (the fake throws on an unknown URL).
  1. Stored count: npm record A (bare id), record B with 2 packages (`B` and `B#npm/other`), Debian record C with 3 release docs (`C`, `C#Debian:11/x`, `C#Debian:12/x`), a `nvd` source row on an npm advisory -> npm stored 2, Debian stored 1; the `nvd` row is not counted.
  2. Prefix count: npm CSV with 5 ids, 3 `MAL-` -> `prefix_skipped` 3. An empty line and a CRLF line are handled.
  3. An enabled ecosystem with no stored row -> `stored` 0.
  4. One CSV answers 500 -> the job rejects; that ecosystem keeps its previous `prefix_skipped` and `at`; the others carry the new `at`.
  5. D1 read error (osv config not JSON is a readConfig throw) -> no put; the job rejects.
  6. `runCron` with `LIVE_COVERAGE_CRON` and osv `csv_base` `http://127.0.0.1:9` writes the stored figures to KV and rejects (production entry point, 0 vendor calls).
  7. EXPLAIN QUERY PLAN of LIVE_STORED_SQL on 10,000 seeded advisories and 12,000 osv source rows: the plan uses the primary key index of `advisory_sources` (`sqlite_autoindex_advisory_sources_1`) and of `advisories` (`sqlite_autoindex_advisories_1`); no `SCAN advisories`.
- `tests/routes/status-live-coverage.tcs-111.test.ts` (project `api`), through `GET /v1/status`:
  1. KV summary npm `{stored: 190, prefix_skipped: 5, at}` and backfill npm skipped 7 -> npm row `live_stored` 190, `live_skipped` 7, `live_at` = at; backfill `imported` and `skipped` unchanged.
  2. `prefix_skipped` 9 > backfill 7 -> `live_skipped` 9.
  3. `prefix_skipped` null -> `live_skipped` null.
  4. No KV summary -> `live_stored`, `live_skipped`, `live_at` null on every row; status 200.
  5. Runtime rows (`node`) -> the 3 fields null.
  6. A tenant-free public route: no key needed, as today.

## QA screens

- `GET https://tocsin.sh/v1/status` after the first 05:53Z run: each OSV coverage row has `live_stored`, `live_skipped`, `live_at`.
- The next scheduled `launch-check` run (Actions, 06:17Z): `cov-count` lines show live numbers; a red run shows `alert: sent` once, and the next red run with the same failure shows `alert: skipped`.

## Design collision check (BH-5791)

Checked 8 listed and 0 derived symbols against main 608b877a454d..608b877a454d and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size

FILES: 7
LINES: 290
DIFF_KB: 45

KIND: bug
SIZE: M
