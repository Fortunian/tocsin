# TCS-138 plan, slice C1: product history marks, Cisco through Actions, launch-check index rule

SLICE: C1 of #138
SLICE-REASON: ordering: C0 (PR #142, 09ad82397aa6) merged the coverage honesty and the vendor run report; its plan deferred this rest until TCS-129 (8c5903f) merged, and it has now merged.

## Already on main (BH-5802)

- 09ad82397aa6 (TCS-138 C0, PR #142) delivered scope item 1 (per-product coverage: `product_catalog.history_complete` and `coverage_since`, `partial_coverage` and CLI exit 3, `/v1/status` `product_coverage`) and most of item 4 (vendor run summary `index_entries`, `documents_fetched`, `advisories_written`; a 0-entry or non-2xx index read is a `failed` run; `sources.last_index_at` and `last_index_entries`). Its acceptance tests are on main: `tests/check/product-coverage.tcs-138.test.ts`, `tests/cli/product-coverage.tcs-138.test.ts`, `tests/ingest/vendor-run-report.tcs-138.test.ts`.
- 8c5903f (TCS-129) delivered the CVE List v5 import route (`src/routes/internal-import-product.ts`), the workflow `.github/workflows/backfill-product.yml`, the script `scripts/backfill/cvelist-import.mjs` and `tests/watch/stack-backfill.tcs-129.test.ts` (1,000 old product advisories make 0 delivery rows). That last test is the ticket's `stack-backfill` acceptance test; this plan does not copy it.
- 4b84282 (TCS-140) made range-less product advisories `check_advisory`. Not in this scope.

Left (this plan):
1. The import route never calls `markProductHistoryComplete`. No product can ever read `complete: true` in prod (C0 plan line 13, D27).
2. Cisco: the cron still fetches `cisco.com` from Workers and gets HTTP 403 on every tick.
3. launch-check has no rule on the vendor index read (C0 put `last_index_at` on `/v1/status`; the script does not read it).
4. The note on #129 that the history part moved here.

## Spec changes from comments

- 7741769690 (board-harness-board, the C0 results sweep): no scope change. It says that the history import, the Cisco 403 fix and the post-deploy nginx probe are still open. This plan delivers the first two (T2, T3 to T6). The probe is post-deploy (QA screens, PR body).

## Reproduction

REPRO: npx vitest run --project api tests/routes/import-product-history.tcs-138.test.ts
OBSERVED: after a full import pass (`start: true`, then `final: true`) through `POST /v1/internal/import-product`, every enabled catalog product still has `history_complete = 0`, so `POST /v1/check` for nginx 1.20.0 answers coverage `complete: false` forever. In prod, `vendor-cisco` has `last_ok_at` NULL and `last_error = "vendor-cisco index HTTP 403 ..."` on every tick, and nothing else reads the Cisco feed.
EXPECTED: the final batch of a full pass sets `history_complete = 1` and `coverage_since` on each product that was enabled and in the catalog when the pass started. Cisco documents arrive through a scheduled GitHub Actions job and the import route. launch-check FAILs a vendor source with no good index read in 48 hours.
ROOT CAUSE: src/routes/internal-import-product.ts:101 (the final batch writes only the namespace-wide `backfill` row through `BACKFILL_UPSERT_SQL` at line 103; no per-product writer runs). Cisco: src/ingest/csaf.ts:392 (`ctx.fetch(indexUrl)` from Workers egress is the only path to the Cisco feed). launch-check: scripts/launch-check.sh:348 (`vendor-age` reads `last_ok_at` only, never `last_index_at`).
BLAST RADIUS: callers of `runCsafIngester` (src/ingest/vendor-cisco.ts, vendor-fortinet.ts, vendor-paloalto.ts through src/ingest/registry.ts `defaultRegistry`); readers of `product_catalog.history_complete` (`PRODUCT_ALIAS_SQL` in src/check/product.ts for POST /v1/check, the stack upload route src/routes/watchlists-stack.ts, MCP `check`/`stackCheck`, CLI `tocsin check`/`tocsin stack check`; `PRODUCT_HISTORY_SQL` in src/site/data.ts for GET /v1/status). Codegraph was not available; this list comes from grep of the symbol names.

Proof on this box that a non-Workers egress reaches the Cisco feed (2026-12-15 ~17:55Z): `curl -sS -w '%{http_code}' https://www.cisco.com/.well-known/csaf/changes.csv` answered `200`, 178,738 bytes, 2,901 lines, first line `2026/cisco-sa-nginx-nov-2026-e8jska2s.json,2026-12-15T14:00:22Z`. The same request with the honest UA `tocsin-import (+https://github.com/Fortunian/tocsin)` also answered 200. No browser UA was used.

## Tasks

### T0. Red tests first
Write the 4 new test files (Acceptance tests below) and run them on the base. They must fail for the reasons in the Reproduction.
VALIDATE: npx vitest run --project api tests/routes/import-product-history.tcs-138.test.ts tests/routes/internal-import-csaf.tcs-138.test.ts tests/ingest/vendor-cisco-import.tcs-138.test.ts; npx vitest run --project launch tests/launch/launch-vendor-index.tcs-138.test.ts — all red on the base, output saved as red.txt
SATISFIES: "A ticket is done when its acceptance tests fail before the change and pass after it" (CLAUDE.md verification contract)

### T1. Migration 0049: Cisco is fed by the import job
`migrations/0049_cisco_import_mode.sql`: one `UPDATE sources SET config_json = json_set(config_json, '$.fetch', 'import', '$.import_max_age_hours', 48) WHERE id = 'vendor-cisco'`. No schema change, no new table, no new index. Header: why (Workers egress gets 403; proof above), the readers (`runCsafIngester`, the import route), the rollback (`json_remove(config_json, '$.fetch')` brings back the Workers fetch), and that a re-run is a no-op (json_set of the same values). Register `tests/worker/migrations.d/0049_cisco_import_mode.txt` (empty). Update `tests/worker/sources.d/vendor-cisco.json` to the new seeded config (TEST-CHANGE below).
VALIDATE: npm run migrate:local && npx vitest run --project api tests/worker/migrations.tcs-1.test.ts
SATISFIES: "Cisco: get the Cisco advisories without the Workers 403 ... fetch in a scheduled GitHub Actions job and post through the import route"

### T2. Per-product history mark on the final import batch
- `src/check/product.ts`: new `PRODUCT_HISTORY_IMPORTED_SQL = "UPDATE product_catalog SET history_complete = 1, coverage_since = ?1 WHERE enabled = 1 AND history_complete = 0 AND julianday(added_at) <= julianday(?2)"` and `markImportedProductsComplete(db, since, startedAt): Promise<number>` (returns `meta.changes`). `markProductHistoryComplete` stays unchanged.
- `src/routes/internal-import-product.ts`: `BACKFILL_UPSERT_SQL ... RETURNING` already returns `started_at` and `coverage_since`; read them. When `final === 1`, call `markImportedProductsComplete(db, row.coverage_since ?? oldest ?? started_at, row.started_at)` after the backfill row write (so a product is never marked before its last batch is stored). Add `products_marked` to the JSON answer. A request that is not final marks nothing.
- `scripts/backfill/cvelist-import.mjs`: print `products_marked` from the final answer (1 line). No other change.
VALIDATE: npx vitest run --project api tests/routes/import-product-history.tcs-138.test.ts tests/routes/internal-import-product.tcs-129.test.ts tests/watch/stack-backfill.tcs-129.test.ts tests/check/product-coverage.tcs-138.test.ts
SATISFIES: "Set history_complete per product only when its import finished" and "the same product after its import returns complete: true; one incomplete product does not mark another product incomplete"

### T3. Split the CSAF ledger loop so a route can use it
`src/ingest/csaf.ts`, no behavior change for the Workers fetch path:
- Extract `recordIndex(vendor, db, cfg, id, text, nowIso, retry)`: readIndex, throw on 0 entries, `SET_INDEX_READ_SQL`, enqueue entries newer than the cursor, `SET_CURSOR_SQL`. Returns `{ index_entries, new_entries, cursor }`.
- Extract `ingestCsafDocument(db, id, row, fetched: { body } | { error }, opts)`: the body of today's per-row loop (parse, `resolveProducts`, `build`, `upsertAdvisory`, ledger `mark`, the write cap). Returns the counts and `stopped`.
- New ledger statement `byIds`: `SELECT doc_id, url, attempts FROM <table> WHERE doc_id IN (SELECT value FROM json_each(?))` (PRIMARY KEY seek).
- `runCsafIngester`: when `cfg.fetch === "import"`, do not fetch. Read `SELECT last_index_at, last_index_entries FROM sources WHERE id = ?` (PRIMARY KEY). If `last_index_at` is null or older than `import_max_age_hours` (config knob, code fallback `CSAF_DEFAULTS.import_max_age_hours = 48`, comment names the config key), throw `"<id> is fed by the import job; no index read since <t> (max <h> h)"`, so the registry records `failed`. Else return ok with summary `fetch=import last_index_at=<t> index_entries=<n>`. Otherwise the code path is today's, built from the 2 helpers.
VALIDATE: npx vitest run --project api tests/ingest/vendor-cisco-import.tcs-138.test.ts tests/ingest/vendor-run-report.tcs-138.test.ts tests/ingest/csaf.tcs-128.test.ts tests/ingest/vendor-cisco.tcs-128.test.ts tests/ingest/vendor-fortinet.tcs-128.test.ts tests/ingest/vendor-paloalto.tcs-128.test.ts
SATISFIES: "A run that could not read its index is failed, not ok" (for the import-fed Cisco row) and "Cisco: get the Cisco advisories without the Workers 403"

### T4. The CSAF import route
New `src/routes/internal-import-csaf.ts`, mounted in `src/app.ts` as `app.route("/v1/internal/import-csaf", internalImportCsaf)` beside the other internal imports. Same `auth` (Bearer `IMPORT_TOKEN`) and the `import.max_body_bytes` body limit as `internal-import.ts`. `:source` must be a key of a code map `{ "vendor-cisco": CISCO, "vendor-fortinet": FORTINET, "vendor-paloalto": PALOALTO }` (404 otherwise) and its sources row must have `config_json.fetch = "import"` (409 otherwise, so the route never writes for a Workers-fed source).
- `GET /:source`: `{ source, cursor, last_index_at, last_index_entries, max_docs, due: [{ doc_id, url }] }`. `due` = `duePending` then `dueFailed`, at most `max_docs_per_tick` (config knob). 1 PK read of sources plus 2 ledger reads on `idx_vendor_cisco_docs_state_next`.
- `POST /:source/index` body `{ index: "<raw index text>" }`: `recordIndex`. 0 entries answers 422 and writes nothing. Answer `{ index_entries, new_entries, cursor }`.
- `POST /:source/documents` body `{ documents: [{ doc_id, document } | { doc_id, error }] }`, at most `max_docs_per_tick` items (413 over). The ledger row (url, attempts) comes from `byIds`. A `doc_id` with no ledger row is counted in `unknown` and skipped (no write). Each known row goes through `ingestCsafDocument`; an `error` item is a failed fetch with the same retry rule as the cron. Answer `{ ok, empty, failed, unknown, upserted, unchanged, deferred, warnings }`.
- The route never fetches a URL. The server writes advisories with `source = <id>` and `source_id = "<CVE>|<vendor:product>"`, idempotent on (source, source_id) through `upsertAdvisory`.
VALIDATE: npx vitest run --project api tests/routes/internal-import-csaf.tcs-138.test.ts
SATISFIES: "fetch in a scheduled GitHub Actions job and post through the import route (as the OSV backfill does)"

### T5. The Actions job and its script
- New `scripts/backfill/csaf-import.mjs`. Exported core `runCsafImport({ base, token, source, indexUrl, fetchApi, fetchVendor, maxRounds })` and a CLI `main()`. Steps: GET `/v1/internal/import-csaf/<source>`; fetch the vendor index with `fetchVendor`; POST it to `/index`; then up to `maxRounds` rounds: GET `due`, fetch each document URL (retry a 5xx or network error `IMPORT_RETRIES` times with backoff; a 4xx or a failed retry becomes an `{ error }` item), POST `/documents`. It stops when `due` is empty. Headers on vendor requests: `accept` and `user-agent: tocsin-import (+https://github.com/Fortunian/tocsin)` only. Exit 1 when the index fetch fails or reads 0 entries, so the Actions run is red.
- New `.github/workflows/import-cisco.yml`: `schedule: cron "23 */6 * * *"` plus `workflow_dispatch`; `concurrency: import-cisco`, no cancel; `permissions: contents: read`; env `TOCSIN_URL: ${{ vars.TOCSIN_URL || 'https://tocsin.sh' }}`, `IMPORT_TOKEN: ${{ secrets.TOCSIN_IMPORT_TOKEN }}` (the existing secret); runs `node scripts/backfill/csaf-import.mjs --source vendor-cisco --index-url https://www.cisco.com/.well-known/csaf/changes.csv`. `timeout-minutes: 30`, the same pattern as backfill-product.yml.
VALIDATE: npx vitest run --project api tests/routes/internal-import-csaf.tcs-138.test.ts (the script core against the real worker, vendor fetch faked) and the workflow YAML case in the same file
SATISFIES: "Do not send a fake browser User-Agent to get past the block" and "fetch in a scheduled GitHub Actions job"

### T6. launch-check: `vendor-index`
`scripts/launch-check.sh`, inside the `PRODUCT_CHECK=1` block after `vendor-age`: a new check `vendor-index`. It reads `/v1/status` `sources[]` where `id` starts with `vendor-`. A source FAILs when `last_index_at` is null ("no index read yet") or older than `VENDOR_MAX_AGE_HOURS` (the existing knob, default 48). The FAIL line names each source with its `last_index_at` and `last_index_entries`. A disabled source is not in `/v1/status` (`STATUS_SOURCES_SQL` reads `enabled = 1`), so it is not judged. Update the header comment list.
VALIDATE: npx vitest run --project launch tests/launch/launch-vendor-index.tcs-138.test.ts tests/launch/launch-check.tcs-129.test.ts
SATISFIES: "launch-check fails when a vendor source has read 0 index entries for 48 hours"

### T7. Docs
- `docs/INFRASTRUCTURE.md`: a short section: product history import marks products complete on its final batch (`products_marked`); the Cisco Actions job (schedule, the secret, how to run it by hand, the fallback if Actions also gets 403: set `enabled = 0` on the row); the launch-check `vendor-index` check.
- `docs/api/sources/vendor-cisco.md`: replace the C0 line "C1 owns the fix" with the import mode (`fetch: "import"`, `import_max_age_hours`, the route paths).
- `docs/BACKFILL.md`: one line under the product import that the final batch sets `history_complete`, and a rerun is needed once after deploy (prod may already have `done_at`).
VALIDATE: grep -n "import-csaf" docs/INFRASTRUCTURE.md docs/api/sources/vendor-cisco.md && grep -n "history_complete" docs/BACKFILL.md
SATISFIES: "If neither works, disable the source row, mark Cisco products complete: false with a warning, and say so in the PR body" (the fallback is documented as an operator step)

### T8. Note on #129
Post one comment on Fortunian/tocsin#129: the history part of wave 6 (per-product `history_complete` from the CVE List import) moved to #138 and its PR. Plain STE, PR link. Run it once, after the PR is open.
VALIDATE: gh issue view 129 -R Fortunian/tocsin --json comments -q '.comments[].body' | grep -c "#138"
SATISFIES: "This moves the history part of wave 6 (#129) here; say so in a comment on #129"

### T9. Final checks
VALIDATE: npm run typecheck && npm test (one at a time, foreground)
SATISFIES: "A ticket is done when its acceptance tests fail before the change and pass after it"

## Files to touch

1. `migrations/0049_cisco_import_mode.sql` (new)
2. `src/check/product.ts`
3. `src/routes/internal-import-product.ts`
4. `src/ingest/csaf.ts`
5. `src/routes/internal-import-csaf.ts` (new)
6. `src/app.ts`
7. `scripts/backfill/csaf-import.mjs` (new)
8. `scripts/backfill/cvelist-import.mjs`
9. `.github/workflows/import-cisco.yml` (new)
10. `scripts/launch-check.sh`
11. `docs/INFRASTRUCTURE.md`
12. `docs/api/sources/vendor-cisco.md`
13. `docs/BACKFILL.md`
14. `tests/worker/migrations.d/0049_cisco_import_mode.txt` (new, empty)
15. `tests/worker/sources.d/vendor-cisco.json`
16. `tests/routes/import-product-history.tcs-138.test.ts` (new)
17. `tests/routes/internal-import-csaf.tcs-138.test.ts` (new)
18. `tests/ingest/vendor-cisco-import.tcs-138.test.ts` (new)
19. `tests/launch/launch-vendor-index.tcs-138.test.ts` (new)

## Verify (run, not edited)

- `tests/worker/migrations.tcs-1.test.ts`, `tests/routes/internal-import-product.tcs-129.test.ts`, `tests/watch/stack-backfill.tcs-129.test.ts`, `tests/check/product-coverage.tcs-138.test.ts`, `tests/ingest/vendor-run-report.tcs-138.test.ts`, `tests/ingest/csaf.tcs-128.test.ts`, `tests/ingest/vendor-cisco.tcs-128.test.ts`, `tests/ingest/vendor-fortinet.tcs-128.test.ts`, `tests/ingest/vendor-paloalto.tcs-128.test.ts`, `tests/launch/launch-check.tcs-129.test.ts`, `tests/backfill/workflow.tcs-32.test.ts`, `npm run typecheck`, `npm test`.

## Tests that must change

- `tests/worker/sources.d/vendor-cisco.json`: the seeded config of vendor-cisco gains `"fetch":"import"` and `"import_max_age_hours":48` (migration 0049 changes the premise that the cron fetches cisco.com from Workers).
- `tests/ingest/vendor-cisco.tcs-128.test.ts`: only if it runs the source through the seeded row config and asserts a Workers index fetch. Then the case sets `fetch` back to unset in its own setup (it tests the Workers path, which stays). If it builds its own config, no change. The executor checks this first and lists the result in the PR body.

## Changed symbols

- function `runCsafIngester`: gains the import mode (`fetch: "import"`); the Workers path is rebuilt from the 2 new helpers with the same statements. callers: left alone: vendor-fortinet.ts and vendor-paloalto.ts keep the Workers path (no `fetch` key).
- function `recordIndex` (new, src/ingest/csaf.ts).
- function `ingestCsafDocument` (new, src/ingest/csaf.ts).
- function `ledgerStatements`: gains `byIds`.
- function `markImportedProductsComplete` (new, src/check/product.ts).
- format `PRODUCT_HISTORY_IMPORTED_SQL` (new).
- route `POST /v1/internal/import-product`: the final batch marks products; the answer gains `products_marked`. callers: left alone: scripts/backfill/cvelist-import.mjs reads named fields only.
- route `GET /v1/internal/import-csaf/:source` (new).
- route `POST /v1/internal/import-csaf/:source/index` (new).
- route `POST /v1/internal/import-csaf/:source/documents` (new).
- verb `scripts/backfill/csaf-import.mjs` (new).
- format `sources.config_json` of vendor-cisco: gains `fetch` and `import_max_age_hours`.
- verb `scripts/launch-check.sh`: new check `vendor-index` under `PRODUCT_CHECK=1`.

## Sibling claims (not touched)

- TCS-139 (live, mail alert hardening) claims `docs/API.md`, `site/docs.generated.ts`, `src/routes/status.ts`, `migrations/0047_mail_alert_hardening.sql`, the `src/mail/*` files and its tests. This plan does not edit them. The internal import routes are documented in docs/INFRASTRUCTURE.md and docs/BACKFILL.md, not docs/API.md (docs/API.md documents no `/v1/internal/` route today). The migration number is 0049 because 0047 is TCS-139's and 0048 exists.

## Shared files

- `docs/BACKFILL.md`: T7 adds one line under the existing product import section (final batch sets `history_complete`; rerun once after deploy). The repo has no `docs/backfill.d/` folder, so the line goes in its sorted place in that section (BH-10004 item 5).
- `docs/RETENTION.md`: not edited. The plan names it only as the place where the existing `vendor_cisco_docs` retention rule lives; this slice adds no table and no retention rule.
- `scripts/launch-check.sh`: T6 adds the `vendor-index` check inside the existing `PRODUCT_CHECK=1` block. The script runs its checks inline and sources no per-check folder, so a new file cannot add a check; it reuses `VENDOR_MAX_AGE_HOURS` and the `/v1/status` read of that block.
- `src/check/coverage.ts`: not edited. The plan names it only in the requirements table as the file C0 (09ad823) already changed.
- `src/ingest/registry.ts`: not edited. The plan names it only in BLAST RADIUS as the path (`defaultRegistry`) through which the cron calls `runCsafIngester`; the import mode lives in the vendor-cisco config row and `src/ingest/csaf.ts`.
- `src/site/data.ts`: not edited. This slice has no site change.
- `tests/worker/migrations.tcs-1.test.ts`: not edited. It runs in T1 VALIDATE and Verify; migration 0049 registers through the new per-migration file `tests/worker/migrations.d/0049_cisco_import_mode.txt` instead.

## Failure modes

- Decision rule: (a) product mark. Marked: enabled = 1, history_complete = 0, added_at <= started_at, final request. Not marked: enabled = 0; added_at after started_at (catalog grew during the pass); a non-final request; already complete (keeps its first coverage_since); added_at same instant in another ISO form (`...00Z` vs `...00.000Z`, julianday compares equal, so marked). (b) Cisco cron in import mode. ok: last_index_at 1 h old; 47 h old. failed: null; 49 h old; unparseable text; `fetch` key set to another value ("worker") uses the Workers path. (c) launch-check `vendor-index`. ok: vendor-fortinet 2 h old with 30 entries. FAIL: null; 49 h old; a non-vendor source (cvelist, nvd-cpe) is never judged by this check (vendor-age still judges it). Source: assumed, every case seeded in the tests. Test: import-product-history, vendor-cisco-import and launch-vendor-index files.
- Exit paths: route 401 (no token), 404 (unknown source), 409 (source not in import mode), 413 (body or item cap), 422 (index read 0 entries) all write nothing. 200 on `/documents` writes the ledger state per item. Script exit 1 on index failure leaves the cursor and ledger unchanged; a red Actions run is the signal. The cron run counter is the registry `last_run_at`. Test: internal-import-csaf file, one case per status.
- Writer/reader round-trip: new format `config_json.fetch` / `import_max_age_hours`: writer migration 0049, readers `runCsafIngester` and the route. New JSON answers of the 3 routes: writer the route, reader `csaf-import.mjs`. Test: the script core runs against the real worker in internal-import-csaf.tcs-138.test.ts (writes advisories from `tests/fixtures/vendor-cisco/cisco-sa-iosxe-webui-privesc-j22saa4z.json`, then a second run writes 0).
- Alert or freeze blast radius: no new alert. The new launch-check FAIL can fire on the first run after deploy for vendor-cisco until the Actions job runs once (1 line, 1 source); `PRODUCT_CHECK` is off until an operator sets it. The Cisco cron reads `failed` until the first Actions run: 1 source, the same state as today.
- Defaults in prod: `import_max_age_hours = 48` (4 missed 6-hourly runs, and it matches launch-check's VENDOR_MAX_AGE_HOURS); Actions schedule every 6 h; `max_docs_per_tick` 20 per request (existing row value).
- Status evidence: the Cisco row reads `ok` only after a good index POST in the last 48 h (`last_index_at`). A product reads complete only after the final batch of a full pass (`history_complete = 1`). `vendor-index` says ok only on a `last_index_at` inside the window.

## Edge cases

- A prod `backfill` row for `product` may already have `done_at` from a run before this ships. Then no product is marked until the next pass. Operator step after deploy: run backfill-product.yml once (a full pass; the script sends `start: true` when `done_at` is set). The PR body says so.
- A 5xx retry of the final batch marks again: the UPDATE skips rows already complete, so it is idempotent.
- Cisco documents can be large. One `/documents` request holds at most `max_docs_per_tick` (20) documents and must stay under `import.max_body_bytes` (8 MB); the script splits a round in two when the JSON is over that size.
- An index entry with a URL outside `doc_url_base`: the script fetches only the URLs the server gives in `due` (built by `readCiscoIndex` from the configured base).
- The cursor seeded by 0042 is 2026-12-15, so the first Actions run enqueues only documents after that date. The Cisco history comes from the CVE List import (Cisco is a CNA there), not from this job.

## Tables looked at

- none: this plan adds no table (it adds no column either; 0049 updates one sources row).

## Entry points

- no user-facing entry point: the change is an internal import route, a cron source mode, an Actions job and a launch-check rule. Users see the result through the existing POST /v1/check, CLI, MCP and /v1/status answers, which C0 already wired.

## Iron laws that bite

- Additive-only schema: 0049 is a data UPDATE of one config row; no DDL.
- DB-driven knobs: `import_max_age_hours` is a config_json key with a code fallback in `CSAF_DEFAULTS` (comment names the key). The route caps read `max_docs_per_tick` and `import.max_body_bytes` rows. No new literal limit without a row.
- Idempotent ingestion on (source, source_id): every write goes through `upsertAdvisory`; the ledger keys on `doc_id`.
- No delivery from history: the 30-day age rule is unchanged; `tests/watch/stack-backfill.tcs-129.test.ts` runs in Verify.
- Indexes: no new query on a new table. New reads: sources PK, ledger PK (`byIds`), ledger `idx_vendor_cisco_docs_state_next` (existing statements), product_catalog bounded under 200 rows (the UPDATE scans it; reference table). EXPLAIN QUERY PLAN for `byIds` is asserted in internal-import-csaf.tcs-138.test.ts (SEARCH using the primary key).
- Retention: no new table and no new growing table (vendor_cisco_docs already has its rule in docs/RETENTION.md).
- Dedup before spend: no metered call. The ledger (doc_id, state) stops a refetch of an ok document.
- Scalable tests: every test fakes cisco.com and GitHub; 0 real network calls (fetch spy refuses and counts, the same pattern as vendor-run-report.tcs-138).
- No secret: the workflow uses the existing `TOCSIN_IMPORT_TOKEN` secret; no new env var.
- UI rules (sortable headers, drill-down, cards): no UI in this slice.
- build-discipline: per-ticket test files; no backgrounded checks; one heavy check at a time.

## Performance

Reads per `/documents` request: 1 sources PK read (config), 1 `byIds` read, then per document the existing `resolveProducts` read and the upserts (about 5 statements per advisory, capped by `max_writes_per_tick` 200). Statement count stays under the 1,000 D1 per invocation limit. No read runs in parallel because each depends on the last. The final import batch adds 1 UPDATE statement. The cron import-mode run adds 1 PK read and removes the index fetch. No screen and no loading skeleton (no UI). Rows in 12 months: vendor_cisco_docs under 10,000; product_catalog under 200; sources about 20.

## ASSUMPTIONS

- "A product's import finished" = the final batch of a full CVE List pass that started after the product was in the catalog. Other reading: a per-product import run; the CVE List zip is not split by product, so that would mean one pass per product.
- GitHub Actions egress reaches cisco.com. Proof is from this box only (HTTP 200, plain UA). If Actions gets 403 too, the Cisco row reads `failed` after 48 h and the documented fallback is `enabled = 0` (an operator step, in the PR body). Other reading: disable the row now; that drops Cisco with no attempt.
- The Cisco cron row stays enabled in import mode, so `/v1/status` still shows it and its state is honest. Other reading: disable the row and add an external-feed flag to the registry; that changes the registry for all sources.
- The 48 h launch-check rule uses `last_index_at` (a read with at least 1 entry), because C0 made a 0-entry read a failure that does not write it. Other reading: count consecutive 0-entry runs; that needs a new store.
- `PRODUCT_CHECK` stays an operator variable. This slice does not turn it on.

## System invariants

(a) Cross-run state: the per-product flag is `product_catalog.history_complete` (PK id). The Cisco cursor and index read are on the `sources` row (PK id). Document dedup is the `vendor_cisco_docs` ledger (PK doc_id). No config JSON is pruned against a capped query.
(b) Side effects: the route writes the ledger row state after the advisory upserts of that document, so `ok` without a write is impossible. The product mark runs after the backfill row write of the final batch. The script never sends a document the server did not list in `due`. Not configured (no token): 401, nothing written.
(c) Negative list for the product mark: a disabled product; a product added mid-pass; a non-final batch; a replay of an old batch with `final` false. For the import-mode cron: a stale or null `last_index_at` never reads ok. For the route: a Workers-fed source (Fortinet, Palo Alto) answers 409.
(d) Neighbors: the cron registry still runs vendor-cisco every tick (1 PK read now, no fetch). The Actions job and the cron never write the same row at once in a way that matters: the cron in import mode writes only the registry status columns, the route writes `last_index_at`, the cursor and the ledger. backfill-product.yml and import-cisco.yml use different concurrency groups and different routes. launch-check `vendor-age` is unchanged.

## Requirements coverage

| Ticket words | Task | File | Test |
|---|---|---|---|
| "Coverage honesty ... a product reads complete: false until its history is imported" | done in C0 (09ad823) | src/check/coverage.ts | tests/check/product-coverage.tcs-138.test.ts (on main) |
| "Set history_complete per product only when its import finished" | T2 | src/routes/internal-import-product.ts, src/check/product.ts | tests/routes/import-product-history.tcs-138.test.ts cases 1 to 4 |
| "the same product after its import returns complete: true" | T2 | src/routes/internal-import-product.ts | tests/routes/import-product-history.tcs-138.test.ts case 5 (POST /v1/check nginx after the final batch: complete true) |
| "import the CVE List v5 history ... bounded batches, resumable, the 30-day age rule keeps it from sending alerts" | done in TCS-129 (8c5903f); T2 adds the mark | src/routes/internal-import-product.ts | tests/watch/stack-backfill.tcs-129.test.ts (Verify), import-product-history case 6 (0 delivery rows after the mark) |
| "say so in a comment on #129" | T8 | (board comment) | gh issue view 129 grep |
| "Cisco: get the Cisco advisories without the Workers 403 ... scheduled GitHub Actions job and post through the import route" | T1, T3, T4, T5 | migration 0049, src/ingest/csaf.ts, src/routes/internal-import-csaf.ts, scripts/backfill/csaf-import.mjs, .github/workflows/import-cisco.yml | tests/routes/internal-import-csaf.tcs-138.test.ts, tests/ingest/vendor-cisco-import.tcs-138.test.ts |
| NEGATIVE "Do not send a fake browser User-Agent" | T5 | scripts/backfill/csaf-import.mjs | internal-import-csaf.tcs-138 case: every vendor request has `user-agent` starting `tocsin-import` and no `Mozilla` |
| NEGATIVE (Workers no longer fetches cisco.com) | T3 | src/ingest/csaf.ts | vendor-cisco-import.tcs-138 case: import-mode run makes 0 fetch calls |
| "If neither works, disable the source row ... say so in the PR body" | T7 (documented fallback) | docs/INFRASTRUCTURE.md | grep check (T7 VALIDATE) |
| "A run that could not read its index is failed, not ok" | done in C0; T3 for the import mode | src/ingest/csaf.ts | tests/ingest/vendor-run-report.tcs-138.test.ts (main); vendor-cisco-import.tcs-138 stale/null cases |
| "the run summary states index entries read, documents fetched, advisories written" | done in C0; T3 summary in import mode; T4 route answer | src/ingest/csaf.ts, src/routes/internal-import-csaf.ts | vendor-cisco-import.tcs-138 summary case; internal-import-csaf.tcs-138 answer fields |
| "launch-check fails when a vendor source has read 0 index entries for 48 hours" | T6 | scripts/launch-check.sh | tests/launch/launch-vendor-index.tcs-138.test.ts |
| "packages/cli test: tocsin check and tocsin stack check exit 3" | done in C0 | packages/cli/src/check.ts | tests/cli/product-coverage.tcs-138.test.ts (main) |
| "After deploy and import: POST https://tocsin.sh/v1/check for nginx 1.20.0 returns at least 1 CVE with a fixed version" | post-deploy probe | — | QA screens below; launch-check `stack-smoke` |

## Acceptance tests

- `tests/routes/import-product-history.tcs-138.test.ts` (api project, the real worker):
  1. A pass `start: true` then `final: true` sets `history_complete = 1` and `coverage_since` = the backfill row's coverage_since on every enabled product with `added_at` before the start; the answer has `products_marked` = that count.
  2. A non-final batch marks nothing.
  3. A disabled product stays 0; a product whose `added_at` is after `started_at` stays 0 (the other products are marked: one incomplete product does not hold back another).
  4. A replayed final batch changes 0 rows and keeps the first `coverage_since`.
  5. After the pass, `POST /v1/check` nginx 1.20.0 (fixture CVE-2021-23017) answers coverage `{ ecosystem: "product", product: "f5:nginx", complete: true }` and no `partial_coverage` skip; before the final batch it answers `complete: false`.
  6. After the mark, an existing stack list has 0 delivery rows (age rule).
- `tests/ingest/vendor-cisco-import.tcs-138.test.ts` (api): vendor-cisco with `fetch: "import"` through `runIngesters`: `last_index_at` null → `failed`, message names "fed by the import job"; 49 h old → `failed`; 1 h old → `ok`, summary has `fetch=import` and `index_entries`; 0 fetch calls in all 3. Fortinet with no `fetch` key still fetches its index (1 call).
- `tests/routes/internal-import-csaf.tcs-138.test.ts` (api): 401 without token; 404 for `osv`; 409 for vendor-fortinet (Workers-fed); 422 for an index of 0 entries with no write; index POST of `tests/fixtures/vendor-cisco/changes.csv` stores `last_index_at`, enqueues entries after the cursor, moves the cursor; GET lists them in `due`; documents POST of the fixture CSAF writes product advisories with source `vendor-cisco`, marks the row `ok`; a second POST writes 0 (`unchanged`); an unknown doc_id is `unknown` with no write; an `error` item marks `failed` with `next_check_at`; over `max_docs_per_tick` items answers 413. EXPLAIN QUERY PLAN of `byIds` shows the primary key. Script core `runCsafImport` against the worker with a faked vendor fetch: 2 runs, the second writes 0; every vendor request has the `tocsin-import` UA and no `Mozilla`; an index 403 ends with an error and no write. Workflow YAML: schedule present, `TOCSIN_IMPORT_TOKEN` as `IMPORT_TOKEN`, runs `scripts/backfill/csaf-import.mjs --source vendor-cisco`.
- `tests/launch/launch-vendor-index.tcs-138.test.ts` (launch project, Miniflare worker, `PRODUCT_CHECK=1`): `vendor-index` FAILs naming vendor-cisco when its `last_index_at` is null; FAILs on 49 h old; ok when every vendor source read its index 1 h ago; cvelist with no index read is not named by this check.

Regression risk suites: the vendor tcs-128 tests, vendor-run-report.tcs-138, internal-import-product.tcs-129, stack-backfill.tcs-129, launch-check.tcs-129, migrations.tcs-1, product-coverage.tcs-138, status-product-coverage.tcs-138.

## QA screens

- Post-deploy, not a browser flow: `curl -s https://tocsin.sh/v1/status | jq '.sources[] | select(.id=="vendor-cisco")'` after the first Actions run: `last_index_at` set, `last_error` null.
- After the operator reruns backfill-product.yml: `curl -s -X POST https://tocsin.sh/v1/check -H 'content-type: application/json' -d '{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.20.0"}]}'` lists at least 1 CVE with a fixed version and coverage `complete: true` for f5:nginx. Before that rerun, the same call answers `complete: false`.
- `https://tocsin.sh/status` (site): the vendor rows read correctly. No UI change in this slice.

```pr-body-requires
## ASSUMPTIONS <- plan ASSUMPTIONS section
TEST-CHANGE: <- Tests that must change
Refs #138 <- the PR closes the last slice; use "Closes #138" only if every requirement row above is delivered
backfill-product.yml <- Edge cases: operator rerun after deploy
enabled = 0 <- T7: the Cisco fallback in the PR body
```

## Design collision check (BH-5791)

Checked 13 listed and 0 derived symbols against main 4b842828e85f..4b842828e85f and 1 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 10
LINES: 520
DIFF_KB: 60

KIND: bug
SIZE: M
