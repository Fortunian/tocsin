# TCS-138 plan: product coverage honesty and vendor run reporting (slice C0)

SLICE: C0 of #138
SLICE-REASON: ordering: the per-product history import, the Cisco Actions import and the launch-check index-age check all edit the TCS-129 r2 files (the product import route, the product backfill workflow and script, src/app.ts, scripts/launch-check.sh). Those files are not on main yet, and the TCS-129 build is in its fix round now. C1 must start after TCS-129 merges. The ticket also says coverage honesty is "first and deployable alone".

## Scope of this slice (C0)

1. Coverage honesty. Coverage for the `product` namespace is per product. A product reads `complete: false` until `product_catalog.history_complete = 1`. `/v1/check`, the stack upload route, the CLI and the MCP tools get it through `runCheck`. `/v1/status` gets a new `product_coverage` list.
2. Vendor run reporting. Each vendor CSAF run states index entries read, new entries, documents fetched and advisories written. A run that reads 0 index entries is `failed`. The time and count of the last good index read are stored on `sources` and shown on `/v1/status`.

## Left for C1 (a child of #138, after TCS-129 merges)

- History import for the catalog products. The product import route sets `history_complete = 1` and `coverage_since` per product through `markProductHistoryComplete` (added in C0). It does not use the namespace-wide `backfill` row. C1 posts the note on #129 that the history part moved here.
- Cisco without the Workers 403: a scheduled GitHub Actions job that fetches the Cisco CSAF files and posts them to an import route. If that fails, C1 disables the source row and marks the Cisco products `complete: false` with a warning. Never a fake browser User-Agent.
- `scripts/launch-check.sh`: FAIL when a vendor source has `last_index_at` older than 48 hours or null. C0 puts `last_index_at` on `/v1/status`.
- The acceptance test `tests/watch/stack-backfill.tcs-NN.test.ts`. The TCS-129 r2 branch already carries `tests/watch/stack-backfill.tcs-129.test.ts`.
- The post-deploy probe: nginx 1.20.0 returns at least 1 CVE after the import.

## Spec changes from comments

none

The thread has 0 comments (checked 2026-12-15 15:3xZ, `gh issue view 138 --json comments` returned `[]`).

## Already on main?

No. `git log origin/main --since=2026-12-15T15:28:30Z` is empty. Main head is 8a9cf81 (TCS-128), the same as the base. No commit on main touches `history_complete`, `product_coverage` or `last_index_at` (`git log origin/main -S` checks in the build: VALIDATE in T0).

## Graph evidence

CodeGraph is not available on this box. I used grep and read the files.
- `runCheck` (src/check/run.ts) callers: src/routes/check.ts:58 and :70 (POST /v1/check, deps and lockfile), src/routes/watchlists-stack.ts:115 (stack upload). The CLI `check` and `stack check` and the MCP `check` and `stackCheck` tools reach it through POST /v1/check.
- `coverageFor` (src/check/coverage.ts) callers: src/check/run.ts:81, src/site/data.ts:205 and :211. site/data.ts passes only OSV ecosystems and `RUNTIMES` (`node php python go deno bun`), never `product`.
- `resolveProducts` / `PRODUCT_ALIAS_SQL` (src/check/product.ts) callers: run.ts:55, watchlists-stack.ts:109. EXPLAIN pin: tests/routes/check-plan.tcs-124.test.ts:35.
- `runCsafIngester` (src/ingest/csaf.ts:370) callers: vendor-cisco.ts, vendor-fortinet.ts, vendor-paloalto.ts, through src/ingest/registry.ts.
- `loadStatus` (src/site/data.ts:157) callers: src/routes/status.ts (JSON), src/routes/site.ts:28 (HTML /status), the home page and the badge (no `coverage` option, so no product read).

## Reproduction

REPRO: npx vitest run --project api tests/check/product-coverage.tcs-138.test.ts
OBSERVED: POST /v1/check with `{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.20.0"}]}` and no nginx advisory answers `affected: []`, `skipped: []` and `coverage: [{"ecosystem":"product","since":"2026-12-15T03:26:44.333Z","complete":true}]`. The CLI then exits 0. The existing assertion tests/check/product.tcs-124.test.ts:115 (`cov?.complete` is `true`) pins this defect on main. A vendor CSAF run whose index parses to 0 entries returns `errors: []`, so the run is `ok` and looks the same as a run that found nothing new.
EXPECTED: A product with `history_complete = 0` and no finding is in `skipped` as `partial_coverage`, its coverage entry says `complete: false`, and the CLI exits 3. A vendor run with an index of 0 entries is `failed`. A run with 0 new entries is `ok` with `index_entries` greater than 0 in its summary.
ROOT CAUSE: src/check/coverage.ts:63 maps the whole `product` ecosystem to the `cvelist` source row, and src/check/coverage.ts:113 calls an ecosystem complete when that source row has `coverage_since`. The cvelist delta starts on 2026-12-15, so its `coverage_since` is set from the first tick, and every product reads complete with no history. Second cause: src/ingest/csaf.ts:388 filters the index by the cursor and never counts or checks the entries it read.
BLAST RADIUS: POST /v1/check (src/routes/check.ts:58, :70), the stack upload route (src/routes/watchlists-stack.ts:115), CLI `tocsin check` and `tocsin stack check`, MCP `check` and `stackCheck`, and GET /v1/status. On the ingest side: the 3 vendor sources vendor-cisco, vendor-fortinet and vendor-paloalto.

## Tables looked at

- none: this plan adds no table. It adds 2 columns to `product_catalog` and 2 columns to `sources`.
- `backfill`: one row per OSV ecosystem. TCS-129 r2 writes one namespace-wide `product` row there, and the ticket says "Do not key this on one namespace-wide flag". A row per product in `backfill` would also mix product ids into the OSV paths of src/site/data.ts (`osvEcosystems` fallback, `cov-count` in launch-check). Not used.
- `product_catalog` (8 columns after this change, under 200 rows in 12 months): one row per product already. The ticket names it. `history_complete` and `coverage_since` go here.
- `sources` (12 columns after this change, about 20 rows): one row per source already, with `last_ok_at`, `last_error` and `coverage_since`. `last_index_at` and `last_index_entries` go here.
- `settings`: for operator knobs, not run state. Not used.

## Tests that must change

- `tests/check/product.tcs-124.test.ts`: it asserts that a product check has coverage `complete: true` when only the cvelist delta runs (line 115). This ticket changes that premise: a product with no imported history is `complete: false`.
- `tests/routes/status-live.tcs-111.test.ts`: it pins the status batch at `2 + ledgers + 3` statements. This ticket adds 1 statement (the product coverage read) to the same batch, so the base becomes `2 + ledgers + 4`.

## Changed symbols

- format `migrations/0046_product_history_coverage.sql`: new migration, 4 `ALTER TABLE ... ADD COLUMN`.
- format `PRODUCT_ALIAS_SQL`: also selects `c.history_complete` and `c.coverage_since`. callers: left alone: watchlists-stack.ts ignores the new fields.
- function `resolveProducts`: also returns `history: Map<productId, { history_complete, coverage_since }>`. callers: left alone: watchlists-stack.ts reads only `deps` and `unknown`.
- function `markProductHistoryComplete` (new, src/check/product.ts): sets `history_complete = 1` and `coverage_since` for one product. The C1 import route is its production caller.
- interface `Coverage`: optional `product` (the catalog id), present only on `product` entries.
- function `coverageFor`: takes an optional per-product history list. A `product` ecosystem gives one entry per checked product. callers: left alone: src/site/data.ts never passes `product`.
- function `runCheck`: the `partial_coverage` decision for a product dependency uses the entry of its own product.
- function `loadStatus`: with `coverage: true` it adds 1 statement and a `product_coverage` list.
- format `STATUS_SOURCES_SQL`: adds `last_index_at` and `last_index_entries`.
- route `POST /v1/check`: per-product coverage entries; `partial_coverage` for a product with no history.
- route `GET /v1/status`: new key `product_coverage`; each source has `last_index_at` and `last_index_entries`.
- function `runCsafIngester`: throws when the index has 0 entries; writes `last_index_at` and `last_index_entries`; sets `result.summary`.
- function `mergeCoverage` and `coverageLine` (packages/cli/src/check.ts): merge key is ecosystem plus product; the line names the product.

## Design collisions

- `GET /v1/status`: combine. TCS-129 r2 adds a `products` block in src/routes/status.ts. This plan adds `product_coverage` in src/site/data.ts and does not edit src/routes/status.ts. The 2 keys have different names, so both merge as they are.
- `GET /v1/status`: combine — PR #141 (00302543fb3c) exports `PRODUCT_COVERAGE_SQL` and `loadProductCoverage` from src/routes/status.ts (it answers "has at least one advisory"), as a third parallel read outside the `loadStatus` batch. This plan's constant in src/site/data.ts must take a different name (for example `PRODUCT_HISTORY_SQL`), so the two exports never clash on import or grep. The `products` key (advisory presence, read by launch-check `cov-product`) and `product_coverage` (history imported) stay separate keys. #141 adds no statement to the `loadStatus` batch, so the `2 + ledgers + 4` count in `status-live.tcs-111` still holds.
- `POST /v1/check`: combine — PR #141 (00302543fb3c) does not edit src/routes/check.ts or src/check/; it only adds the launch-check `stack-smoke` call (nginx 1.20.0 must list CVE-2021-23017 in `affected`). This plan keeps a product with a finding in `affected` and only adds `partial_coverage` for a product with no finding, so `stack-smoke` still passes. The #141 import route writes the namespace-wide `backfill` row for `product`; this plan does not read that row for product coverage (per-product `history_complete` only), and C1 wires `markProductHistoryComplete` into that route.
- `PRODUCT_ALIAS_SQL` / `resolveProducts`: no open PR changes them (TCS-129 r2 does not touch src/check/product.ts).

## Sibling claims (not touched)

- TCS-129 (live build, fix round): its claim holds the product import route, the product backfill workflow and script, src/app.ts, src/routes/status.ts, src/ingest/cvelist.ts, src/ingest/registry.ts, scripts/launch-check.sh, docs/INFRASTRUCTURE.md, the site files and its migrations 0043 to 0045. This plan does not edit them. The C1 work that needs them waits for TCS-129 to merge.
- One overlap is kept on purpose: the TCS-124 product test listed under "Tests that must change" is also in the TCS-129 claim. The two edits touch different lines (TCS-129 edits the 20-product SELECT at line 11; this plan edits the coverage assertion at line 113 to 115). It cannot be avoided, because that assertion pins the defect.
- Migration number: TCS-129 r2 uses 0043, 0044 and 0045. This plan uses 0046 so the 2 PRs do not collide. Wrangler applies unapplied migrations by name, so either merge order works.

## Files to touch

1. `migrations/0046_product_history_coverage.sql` (new)
2. `tests/worker/migrations.d/0046_product_history_coverage.txt` (new, empty registry file)
3. `src/check/product.ts`
4. `src/check/coverage.ts`
5. `src/check/run.ts`
6. `src/site/data.ts` (conflict hotspot #1; see Shared files)
7. `src/ingest/csaf.ts`
8. `packages/cli/src/check.ts`
9. `docs/API.md`
10. `site/docs.generated.ts` (generated by `npm run gen:docs` from docs/API.md)
11. `docs/api/sources/vendor-cisco.md`
12. `docs/api/sources/vendor-fortinet.md`
13. `docs/api/sources/vendor-paloalto.md`
14. `tests/check/product-coverage.tcs-138.test.ts` (new)
15. `tests/ingest/vendor-run-report.tcs-138.test.ts` (new)
16. `tests/routes/status-product-coverage.tcs-138.test.ts` (new)
17. `tests/cli/product-coverage.tcs-138.test.ts` (new)
18. `tests/mcp/stack-check.tcs-138.test.ts` (new)
19. `tests/check/product.tcs-124.test.ts` (test change, see above)
20. `tests/routes/status-live.tcs-111.test.ts` (test change, see above)

## Shared files

- `src/site/data.ts` is conflict hotspot #1 (1 conflict, 1 rebase in 30 days). The change is 1 SQL constant (2 more columns), 1 more statement in the coverage batch and 1 new key. There is no smaller seam: `loadStatus` owns the one status batch, and a second batch would break the one-round-trip rule. TCS-129 r2 does not edit this file.
- `docs/API.md` is the hand-written API page (the `/v1/check` coverage paragraph and the `/v1/status` example live only there). `site/docs.generated.ts` is its generated view; the build runs `npm run gen:docs`, never a hand edit. Vendor run reporting goes in the per-source folder `docs/api/sources/`, one line per vendor file.
- `src/check/coverage.ts`: T3 and T4 edit `coverageFor`, the `Coverage` and `CoverageRows` types, and add the one per-product helper that both the check and the status use. The root cause is in this file (lines 63 and 113). A new file cannot change the rule that `coverageFor` applies, and a second home for the helper would let the check and the status drift.
- `docs/RETENTION.md`: not edited. The T1 migration header only cites its existing rule for reference rows (`product_catalog`, `sources`). This plan adds no growing table, so the page needs no new line.
- `scripts/launch-check.sh`: not edited in C0. It is in the TCS-129 claim, and the 48-hour vendor check is C1 work after TCS-129 merges.
- `src/ingest/registry.ts`: not edited. It is in the TCS-129 claim. It is named only as the caller of `runCsafIngester`; its `failed` and `last_error` handling is used as it is.
- `tests/routes/coverage-hold.tcs-109.test.ts`: not edited. It is a regression suite that T3 runs; new cases go in the new `*.tcs-138.*` files.
- `tests/routes/status-coverage.tcs-32.test.ts`: not edited. It is a regression suite that T4 runs; new cases go in `tests/routes/status-product-coverage.tcs-138.test.ts`.
- `tests/worker/migrations.tcs-1.test.ts`: not edited. T1 runs it; the migration registers through the new file `tests/worker/migrations.d/0046_product_history_coverage.txt` (one file per migration).

## Verify (run, not edited)

- `npm run typecheck`
- `npm test`
- `tests/routes/check-plan.tcs-124.test.ts` (EXPLAIN of PRODUCT_ALIAS_SQL must still show the 2 primary key seeks)
- `tests/worker/migrations.tcs-1.test.ts` (reads the migrations.d registry)
- `tests/ingest/vendor-cisco.tcs-128.test.ts`, `vendor-fortinet.tcs-128.test.ts`, `vendor-paloalto.tcs-128.test.ts`, `csaf.tcs-128.test.ts`
- `tests/routes/status-coverage.tcs-32.test.ts`, `status-ledger.tcs-50.test.ts`, `coverage-hold.tcs-109.test.ts`, `pending-release.tcs-113.test.ts`
- `tests/cli/check-coverage.tcs-32.test.ts`, `tests/cli/stack.tcs-125.test.ts`, `tests/mcp/stack-check.tcs-125.test.ts`, `tests/watch/stack.tcs-125.test.ts`
- the docs freshness test in `tests/docs/`

## Tasks

### T0. Prove the defect on the base
Write `tests/check/product-coverage.tcs-138.test.ts` and `tests/ingest/vendor-run-report.tcs-138.test.ts` first (T7, T8), run them on the unchanged code and save the output as red.txt. Check main once more for the symbols.
VALIDATE: npx vitest run --project api tests/check/product-coverage.tcs-138.test.ts tests/ingest/vendor-run-report.tcs-138.test.ts exits non-zero on the base commit; git log origin/main -Shistory_complete -Slast_index_at --oneline prints nothing
SATISFIES: CLAUDE.md "A ticket is done when its acceptance tests fail before the change and pass after it"; ticket Why item 1 "a user reads an old, vulnerable version as clean"

### T1. Migration 0046
`migrations/0046_product_history_coverage.sql`, additive only:
```
ALTER TABLE product_catalog ADD COLUMN history_complete INTEGER NOT NULL DEFAULT 0;
ALTER TABLE product_catalog ADD COLUMN coverage_since TEXT;
ALTER TABLE sources ADD COLUMN last_index_at TEXT;
ALTER TABLE sources ADD COLUMN last_index_entries INTEGER;
```
The header states: every product starts at 0, because no product history is imported yet (production holds 1 product advisory); the writer (`markProductHistoryComplete`, called by the C1 import route) and the readers (`PRODUCT_ALIAS_SQL`, `PRODUCT_COVERAGE_SQL`, `STATUS_SOURCES_SQL`, `runCsafIngester`); the queries and their indexes (product_catalog PRIMARY KEY for the check read; a bounded read of under 200 reference rows for status; sources PRIMARY KEY for the vendor UPDATE); retention: reference rows, the same rule as `product_catalog` and `sources` in docs/RETENTION.md (no delete job, no growth per run). No DROP, no rename, no CHECK list. Add the empty registry file `tests/worker/migrations.d/0046_product_history_coverage.txt`.
VALIDATE: npm run migrate:local exits 0; npx vitest run --project api tests/worker/migrations.tcs-1.test.ts passes
SATISFIES: ticket Scope 1 "a row per product, for example in backfill or on product_catalog: history_complete, coverage_since"

### T2. Per-product history in the product read (src/check/product.ts)
- `PRODUCT_ALIAS_SQL` also selects `c.history_complete AS history_complete, c.coverage_since AS coverage_since`. No new statement and no new join, so the check keeps its statement count.
- `resolveProducts` also returns `history: { product: string; complete: boolean; since: string | null }[]` (one per resolved catalog id, deduped).
- New `PRODUCT_HISTORY_DONE_SQL = "UPDATE product_catalog SET history_complete = 1, coverage_since = ? WHERE id = ?"` and `markProductHistoryComplete(db, productId, since)`. It is the one writer of the flag. The C1 import route calls it after the last batch of a product. In C0 only the tests call it (the ticket's "after its import" case).
VALIDATE: npx vitest run --project api tests/check/product-coverage.tcs-138.test.ts tests/routes/check-plan.tcs-124.test.ts passes
SATISFIES: ticket Scope 1 "Set history_complete per product"; acceptance "the same product after its import returns complete: true"

### T3. Per-product coverage in coverageFor and runCheck (src/check/coverage.ts, src/check/run.ts)
- `Coverage` gets an optional `product?: string`.
- `CoverageRows` gets an optional `products?: { product: string; complete: boolean; since: string | null }[]`.
- In `coverageFor`, the `product` ecosystem gives one entry per product of `rows.products`, sorted by product id: `{ ecosystem: "product", product, since: p.since ?? cvelist.coverage_since ?? null, complete: p.complete && cvelist row has coverage_since }`. When no product resolved, no `product` entry. The other ecosystems are unchanged.
- In `runCheck`, pass `products.history` into `coverageFor`. Key the partial map by `product:<id>` for a product dependency (its `name` is the catalog id after `resolveProducts`) and by ecosystem for the rest. A product with no finding and no other skip reason gets `{ reason: "partial_coverage", since }`. A product with a finding stays in `affected`.
- No new statement in the check batch.
VALIDATE: npx vitest run --project api tests/check/product-coverage.tcs-138.test.ts tests/check/product.tcs-124.test.ts tests/routes/coverage-hold.tcs-109.test.ts tests/routes/pending-release.tcs-113.test.ts passes
SATISFIES: ticket Scope 1 "a product reads complete: false until its history is imported ... a check on a product without history gives partial_coverage ... Do not key this on one namespace-wide flag"

### T4. Product coverage and index fields on /v1/status (src/site/data.ts)
- `STATUS_SOURCES_SQL` adds `last_index_at, last_index_entries`.
- New `PRODUCT_COVERAGE_SQL = "SELECT id, history_complete, coverage_since FROM product_catalog WHERE enabled = 1 ORDER BY id"` in `coverageStmts` (the same batch, only with `coverage: true`).
- `data.product_coverage = [{ product, since, complete }]`, built by the same rule as T3 (one shared helper in src/check/coverage.ts, so the check and status cannot drift).
- The HTML page /status is not changed.
VALIDATE: npx vitest run --project api tests/routes/status-product-coverage.tcs-138.test.ts tests/routes/status-live.tcs-111.test.ts tests/routes/status-coverage.tcs-32.test.ts tests/routes/status-ledger.tcs-50.test.ts passes
SATISFIES: ticket Scope 1 "/v1/check, /v1/status ... use it"

### T5. CLI coverage per product (packages/cli/src/check.ts)
- `isCoverage` accepts an optional string `product`.
- `mergeCoverage` merges by `ecosystem + product`, so 2 products never merge into one entry.
- `coverageLine` prints `product f5:nginx partial (since 2026-12-15)`.
- The exit code logic does not change: partial coverage and 0 affected is exit 3 (`isPartial`). `tocsin stack check` already exits 3 when `skipped` is not empty; packages/cli/src/stack.ts is not changed.
VALIDATE: npx vitest run --project cli tests/cli/product-coverage.tcs-138.test.ts tests/cli/check-coverage.tcs-32.test.ts tests/cli/stack.tcs-125.test.ts passes
SATISFIES: ticket Scope 1 "the CLI ... so a check on a product without history gives partial_coverage and CLI exit 3, never exit 0"; acceptance "packages/cli test: tocsin check and tocsin stack check exit 3"

### T6. Vendor run reporting (src/ingest/csaf.ts)
- Read all index entries first: `const read = vendor.readIndex(...)`. If `read.length === 0`, throw `Error("<id> index read 0 entries from <url>")`. The registry records the run as `failed` with that text in `last_error`. A non-2xx index answer already throws (`index HTTP 403 for ...`); keep that.
- After a good index read, one statement: `UPDATE sources SET last_index_at = ?, last_index_entries = ? WHERE id = ?` (primary key).
- `result.summary = "index_entries=<n> new_entries=<m> documents_fetched=<f> advisories_written=<w>"`. The registry already puts the summary before the errors in `last_error` of a failed run. The JSON log line gets `index_entries` and `new_entries`.
- No new knob, no fetch header change. The Cisco 403 stays a `failed` run in C0.
VALIDATE: npx vitest run --project api tests/ingest/vendor-run-report.tcs-138.test.ts tests/ingest/csaf.tcs-128.test.ts tests/ingest/vendor-cisco.tcs-128.test.ts tests/ingest/vendor-fortinet.tcs-128.test.ts tests/ingest/vendor-paloalto.tcs-128.test.ts passes
SATISFIES: ticket Scope 4 "the run summary states index entries read, documents fetched, advisories written. A run that could not read its index is failed, not ok"; Why item 3 "A run that reads nothing must not look the same as a run that read the index and found nothing new"

### T7. Acceptance tests: coverage
Write `tests/check/product-coverage.tcs-138.test.ts`, `tests/routes/status-product-coverage.tcs-138.test.ts`, `tests/cli/product-coverage.tcs-138.test.ts` and `tests/mcp/stack-check.tcs-138.test.ts` (cases in "Acceptance tests" below). Change the 2 tests under "Tests that must change". Each new test seeds its own rows with ids unique to TCS-138 and uses RFC 5737 IPs.
VALIDATE: npx vitest run --project api tests/check/product-coverage.tcs-138.test.ts tests/routes/status-product-coverage.tcs-138.test.ts && npx vitest run --project cli tests/cli/product-coverage.tcs-138.test.ts && npx vitest run --project mcp tests/mcp/stack-check.tcs-138.test.ts passes; a mutation (coverageFor returns complete: true for product) turns the first file red
SATISFIES: ticket acceptance "tests/check/product-coverage.tcs-NN.test.ts" and "packages/cli test"

### T8. Acceptance test: vendor run report
Write `tests/ingest/vendor-run-report.tcs-138.test.ts` on the existing fake (`tests/ingest/vendor-fake.tcs-128.ts`, 0 network calls; a spy on `globalThis.fetch` asserts 0 real calls).
VALIDATE: npx vitest run --project api tests/ingest/vendor-run-report.tcs-138.test.ts passes; a mutation (remove the 0-entries throw) turns it red
SATISFIES: ticket acceptance "tests/ingest/vendor-run-report.tcs-NN.test.ts"

### T9. Docs
- `docs/API.md`: the `/v1/check` coverage paragraph says a `product` entry is per product and carries `product`, and is `complete: false` until that product's history is imported. The `/v1/status` section adds `product_coverage`, `last_index_at` and `last_index_entries`.
- `npm run gen:docs` regenerates `site/docs.generated.ts`.
- `docs/api/sources/vendor-{cisco,fortinet,paloalto}.md`: one line each: the run summary fields, and an index of 0 entries is a failed run. vendor-cisco.md also states that Workers egress gets HTTP 403 from cisco.com today and C1 owns the fix.
VALIDATE: npm run gen:docs then git diff --exit-code site/docs.generated.ts after commit; npx vitest run --project docs passes
SATISFIES: ticket Scope 1 and Scope 4 (the published contract of /v1/check and /v1/status says what the code does; iron rule 10 "Advisory text that we publish is a fact")

### T10. Final checks
VALIDATE: npm run typecheck exits 0; npm test exits 0 (one heavy check at a time, in the foreground)
SATISFIES: CLAUDE.md verification contract

## Edge cases

- A check with 2 products, one complete and one not: only the incomplete one is `partial_coverage` (acceptance case 3).
- A product with history but no cvelist `coverage_since` (the delta never ran): `complete: false`.
- A product with a finding and no history: it stays in `affected`; coverage still says `complete: false`; CLI exit 1, never 0.
- An unknown product name: `unknown_product` as before; no coverage entry for it.
- A product named by 2 aliases in one check (`postgres`, `PostgreSQL`): one coverage entry (deduped by catalog id).
- A disabled product (`enabled = 0`): not resolved (as today), and not in `product_coverage`.
- The stack route stores deps by catalog id and calls `runCheck` again: alias kind 1 (the id itself) resolves, so history is read the same way.
- A vendor index with entries all older than the cursor: `ok`, `new_entries=0`, `index_entries>0`, `last_index_at` updated.
- A vendor index that answers 200 with a body that parses to 0 entries (HTML error page, empty RSS): `failed`, `last_index_at` not changed.
- A vendor index 403: `failed` (unchanged behaviour), `last_index_at` not changed.

## Iron laws, how they apply

- Additive schema: 4 ADD COLUMN, no drop, no rename, no CHECK list. Not Supabase (D1), so no RLS.
- Indexes: the check read uses the product_catalog and product_aliases primary keys (pinned by tests/routes/check-plan.tcs-124.test.ts). The status read is a bounded read of product_catalog (under 200 rows by catalog design, migration 0039 header), the same pattern as the `sources` read. The vendor UPDATE uses the sources primary key. The status test runs EXPLAIN QUERY PLAN on `PRODUCT_COVERAGE_SQL` and asserts it reads only `product_catalog` with no temp B-tree for a join.
- Retention: no growing table. The new columns are on reference tables whose rows never grow per run.
- No correlated subquery.
- DB-driven config: no new limit, rate or threshold in C0. The 48-hour rule is a launch-check knob in C1 (`VENDOR_MAX_AGE_HOURS` style).
- Dedup before spend: no metered call is added. The vendor fetches are free public feeds and keep their ledger.
- De-AI voice: no LLM text. The CLI line and docs are plain sentences.
- UI rules (sortable headers, list over cards, drill-down, 375 px): no screen changes. The HTML /status page is not edited.
- Model ids: none.
- Scalable tests: no vendor is called. The vendor tests use the fetch fake of TCS-128 and a spy that refuses real network calls. Each test seeds its own ids.
- Repo iron rule 8 (feed reads are cheap): /v1/check keeps 1 batch with the same statement count. /v1/status adds 1 statement to its one batch.

## Build-discipline rules that bite this ticket

- D1 / D63: each acceptance test is run red on the base (T0) and against a mutation (T7, T8).
- D2: the coverage tests go through POST /v1/check and GET /v1/status on `exports.default.fetch`, not only through `coverageFor`.
- D9 / D13: a vendor run that read 0 index entries must not record `ok`.
- D11: `history_complete` absent or 0 is incomplete; never `?? 1`.
- D12: completeness is earned per product.
- D25: no edits to TCS-129 files; no regenerated file except `site/docs.generated.ts` from `npm run gen:docs`.
- D27: `markProductHistoryComplete` has no production caller in C0. The PR body says so, and C1 wires it into the import route.
- D56: tests assert the fields this ticket owns (`product_coverage`, a coverage entry's `complete` and `product`, `skipped` reasons, `last_index_*`), never the whole payload.
- D65: new cases in new `*.tcs-138.*` files; the 2 changed tests are listed with TEST-CHANGE lines.
- D67: the PR body says `Refs #138`, never `Closes #138`, because C1 is still owed.

## Performance

- POST /v1/check: reads unchanged: 1 alias read (now 2 more columns), then 1 batch (cursor, candidate chunks, backfill, sources, optional node hold). Statement count unchanged.
- GET /v1/status: 1 batch, base + 1 statement (`PRODUCT_COVERAGE_SQL`). The social read still runs in parallel (src/routes/status.ts, not changed).
- Vendor run: + 1 UPDATE per run (3 sources, every 10 minutes).
- Rows in 12 months: product_catalog under 200; sources about 20; no list screen.
- No loading skeleton: no screen.

## Entry points

- POST /v1/check (existing API): touched, through `runCheck`.
- Stack upload route `POST /v1/watchlists/:id/stack` (existing): touched, through `runCheck`; the answer carries the same coverage.
- CLI `tocsin check` and `tocsin stack check`: touched (`check.ts` coverage line); `stack check` no change, because it already exits 3 on any skipped item.
- MCP `check` and `stack_check` tools: no change, because they pass `skipped` through and call any skipped item "not checked" or "Not clean". A new test pins that for `partial_coverage`.
- GET /v1/status (JSON): touched (`product_coverage`, source index fields).
- HTML /status page: no change, because the ticket names /v1/status and a new table there would need its own sortable-header work; the JSON carries the data.
- Site, nav, builders, in-app AI: no change, because this API has no such screens for product coverage.

## ASSUMPTIONS

- Slicing: the ticket is one hotfix, but 3 of its 4 scope items need files that the live TCS-129 build owns and that are not on main. I assumed C0 = coverage honesty plus vendor run reporting, and C1 = history import, Cisco, the launch-check rule and the post-deploy probe. Other reading: build all 4 now; that build overlaps TCS-129 on 8 files and is deferred.
- Store: I assumed 2 columns on `product_catalog` (the ticket's own example). Other reading: one `backfill` row per product, which mixes product ids into the OSV backfill paths.
- Complete rule: I assumed a product is complete only when `history_complete = 1` and the cvelist delta has `coverage_since`. Other reading: `history_complete` alone.
- `since` for a product with no history: I assumed the cvelist delta start (what Tocsin holds). Other reading: null.
- /v1/status shape: I assumed a new key `product_coverage`, not new rows in `coverage`. The existing `coverage` list is pinned as "one per OSV ecosystem and runtime" by tests and launch-check, and TCS-129 adds a `products` key. Other reading: add `product` rows to `coverage`.
- HTML /status: I assumed no change. Other reading: a product coverage table on /status.
- Every product starts with `history_complete = 0`, including the 3 appliance vendors, because their cursors also start on 2026-12-15. After deploy, every product check with no finding answers `partial_coverage` and the CLI exits 3. That is the honest state the ticket asks for.
- Empty index: I assumed an index that answers 200 but parses to 0 entries is "could not read its index", so `failed`. The 3 real vendor indexes are never empty. Other reading: `ok` with a warning.
- Run summary storage: I assumed `last_index_at` and `last_index_entries` columns on `sources` plus `result.summary` (in the log, and in `last_error` on a failed run). Other reading: a new column for the full summary text of every run.
- MCP: I assumed no code change; the tools already call a skipped item not clean. Other reading: add a `reason` to each unresolved item, which changes the TCS-125 MCP test.
- The note on #129 ("the history part moved here") belongs to C1, when the history work actually moves.

```pr-body-requires
## ASSUMPTIONS <- plan ASSUMPTIONS section
TEST-CHANGE: tests/check/product.tcs-124.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/status-live.tcs-111.test.ts <- Tests that must change
Refs #138 <- SLICE C0 of #138 (D67)
markProductHistoryComplete <- D27: no production caller until C1
```

## System invariants

(a) Cross-run state: `product_catalog.history_complete` / `coverage_since` (natural key: product id, the primary key) and `sources.last_index_at` / `last_index_entries` (natural key: source id). No config_json, no KV. Nothing prunes these rows.
(b) Side effects: the only external side effect is the vendor index fetch. Success (2xx and at least 1 entry): `last_index_at` and `last_index_entries` written, then the ledger work as today, then `ok` or `failed` by record errors. Failure (non-2xx, network error, 0 entries): nothing written to `last_index_*`, the run throws, the registry writes `failed` and `last_error`. "Recorded as read without a read" cannot happen, because the UPDATE runs only after the entries are in memory.
(c) Negative list for the coverage decision (must NOT mark a product complete): a product with `history_complete = 0` and an affected finding; a product with `history_complete = 1` while cvelist `coverage_since` is null; product B when only product A was imported; the namespace-wide `backfill` row `product` with `done_at` set (TCS-129 writes it; it must not make any product complete). Must NOT mark a vendor run ok: an index answer 200 with an HTML body; an empty RSS channel; a 403. The tests include each of these.
(d) Neighbours: the cvelist cron keeps writing `sources.coverage_since` once (unchanged). The TCS-129 import route writes the `backfill` `product` row; C0 ignores that row for coverage, and C1 makes the route call `markProductHistoryComplete`. The dependency match pass and webhook enqueue do not read coverage, so deliveries do not change. The registry status write (`MARK_OK` / `MARK_FAILED`) is unchanged; the vendor UPDATE touches only the 2 new columns, so it never races `last_ok_at` or `last_error`. launch-check today does not read the new fields; `cov-count` filters `imported != null`, so `product_coverage` (a separate key) cannot change it.

## Requirements coverage

| Ticket words | Task | File | Test |
|---|---|---|---|
| "coverage for the product namespace is per product, and a product reads complete: false until its history is imported" | T1, T2, T3 | migrations/0046_product_history_coverage.sql, src/check/coverage.ts, src/check/run.ts | tests/check/product-coverage.tcs-138.test.ts case 1 |
| "a row per product ... history_complete, coverage_since" | T1, T2 | migrations/0046_product_history_coverage.sql, src/check/product.ts | tests/check/product-coverage.tcs-138.test.ts case 2 |
| "/v1/check, /v1/status, the CLI, the MCP tools and the stack routes use it" | T3, T4, T5 | src/check/run.ts, src/site/data.ts, packages/cli/src/check.ts | tests/check/product-coverage.tcs-138.test.ts case 4 (stack route), tests/routes/status-product-coverage.tcs-138.test.ts, tests/cli/product-coverage.tcs-138.test.ts, tests/mcp/stack-check.tcs-138.test.ts |
| "gives partial_coverage and CLI exit 3, never exit 0" (negative) | T3, T5 | src/check/run.ts, packages/cli/src/check.ts | tests/cli/product-coverage.tcs-138.test.ts cases 1 and 2 |
| "Do not key this on one namespace-wide flag" (negative) | T3 | src/check/coverage.ts | tests/check/product-coverage.tcs-138.test.ts cases 3 and 5 |
| "Set history_complete per product only when its import finished" | T2 now (writer); C1 wires the import route | src/check/product.ts | tests/check/product-coverage.tcs-138.test.ts case 2; C1 import route test |
| "History for the catalog products: import the CVE List v5 history ... bounded batches, resumable, the 30-day age rule" | C1 (after TCS-129) | C1: the product import route and script | C1 test; tests/watch/stack-backfill.tcs-129.test.ts on the TCS-129 branch |
| "Cisco: get the Cisco advisories without the Workers 403 ... Do not send a fake browser User-Agent" | C1; C0 adds no fetch header (negative) | C1: a Cisco Actions job; C0: src/ingest/csaf.ts unchanged headers | C1 test; tests/ingest/vendor-run-report.tcs-138.test.ts case 4 asserts the index request has no `user-agent` header set by Tocsin |
| "the run summary states index entries read, documents fetched, advisories written" | T6 | src/ingest/csaf.ts | tests/ingest/vendor-run-report.tcs-138.test.ts case 2 |
| "A run that could not read its index is failed, not ok" | T6 | src/ingest/csaf.ts | tests/ingest/vendor-run-report.tcs-138.test.ts cases 1 and 3 |
| "launch-check fails when a vendor source has read 0 index entries for 48 hours" | T4, T6 (data on /v1/status); C1 (the script check) | src/site/data.ts, src/ingest/csaf.ts; C1: scripts/launch-check.sh | tests/routes/status-product-coverage.tcs-138.test.ts case 3; C1 launch test |
| "importing 1,000 old product advisories makes 0 delivery rows for an existing stack list" | C1 / TCS-129 | C1 | tests/watch/stack-backfill.tcs-129.test.ts (TCS-129 branch) |
| "After deploy and import: POST https://tocsin.sh/v1/check for nginx 1.20.0 returns at least 1 CVE ... before the import ... complete: false" | C0 delivers the "before the import" half; C1 the probe after import | src/check/coverage.ts | tests/check/product-coverage.tcs-138.test.ts case 1 (nginx 1.20.0); C1 post-deploy probe |

## Acceptance tests

`tests/check/product-coverage.tcs-138.test.ts` (vitest, `--project api`, through `exports.default.fetch` POST /v1/check, IPs 192.0.2.138 to .143):
1. nginx 1.20.0, `f5:nginx` with `history_complete = 0`, no nginx advisory seeded: `affected` is `[]`; `skipped` holds 1 item with reason `partial_coverage` and dependency name `f5:nginx`; the coverage entry with `product: "f5:nginx"` has `complete: false` and `since` equal to the cvelist `coverage_since`.
2. The same product after `markProductHistoryComplete(db, "f5:nginx", "1999-01-01T00:00:00Z")`: the entry has `complete: true`, `since` `1999-01-01T00:00:00Z`; `skipped` has no `partial_coverage`.
3. nginx and postgres in one check, only `f5:nginx` marked complete: the `f5:nginx` entry is complete and has no skip; the `postgresql:postgresql` entry is `complete: false` with 1 `partial_coverage` skip.
4. The stack upload route (`POST /v1/watchlists/:id/stack` with a fixture key) for an unmarked product answers the same `partial_coverage` skip and `complete: false` entry.
5. A `backfill` row `product` with `done_at` set does not make an unmarked product complete.
6. A product with a seeded affected advisory and no history: it is in `affected`, and its coverage entry is still `complete: false`.
Each case restores the flag it set (seeded rows use unique TCS-138 ids, and each case marks its own product or resets it in `afterEach`).

`tests/ingest/vendor-run-report.tcs-138.test.ts` (fake fetch of TCS-128, 0 real calls):
1. Index URL answers 403: the run through `runIngesters` records `last_error` with `HTTP 403`, `last_ok_at` unchanged, `last_index_at` null.
2. Index with 2 entries, both older than the cursor: status `ok`; `result.summary` contains `index_entries=2` and `new_entries=0`; `sources.last_index_entries` is 2 and `last_index_at` is the run time.
3. Index answers 200 with a body that parses to 0 entries (an empty Fortinet RSS channel, and an HTML page for Cisco): status `failed`, `last_error` contains `index read 0 entries`, `last_index_at` unchanged.
4. Index with 1 new entry and its document: `summary` has `documents_fetched=1` and `advisories_written` equal to the written rows; the index request carries no `user-agent` header set by Tocsin.

`tests/routes/status-product-coverage.tcs-138.test.ts` (GET /v1/status):
1. `product_coverage` has one entry per enabled catalog product, sorted by id; an unmarked product is `complete: false`; a marked one is `complete: true`.
2. A disabled product is not listed.
3. Each vendor source in `sources` has `last_index_at` and `last_index_entries` properties.
4. EXPLAIN QUERY PLAN of `PRODUCT_COVERAGE_SQL` reads only `product_catalog`.

`tests/cli/product-coverage.tcs-138.test.ts` (fake io and fake API answers of tests/cli/helpers.tcs-13.ts):
1. `tocsin check` with an answer of 0 affected, 1 `partial_coverage` skip and a `product` coverage entry `complete: false`: exit 3; the coverage line names `f5:nginx` partial.
2. `tocsin stack check` with the same answer: exit 3.
3. 2 product entries (one complete, one not) stay 2 entries in `--json` output.

`tests/mcp/stack-check.tcs-138.test.ts`: the `stackCheck` tool with an answer of 0 affected and 1 `partial_coverage` skip says "Not clean" and lists the product as not checked.

Changed tests: `tests/check/product.tcs-124.test.ts` (the coverage entry for `postgresql:postgresql` is `complete: false` until marked) and `tests/routes/status-live.tcs-111.test.ts` (base `2 + ledgers + 4`).

Suites at regression risk: tests/routes/check-plan.tcs-124.test.ts, tests/routes/status-coverage.tcs-32.test.ts, tests/routes/status-ledger.tcs-50.test.ts, tests/routes/coverage-hold.tcs-109.test.ts, tests/routes/pending-release.tcs-113.test.ts, tests/check/appliance-check.tcs-128.test.ts, tests/ingest/csaf.tcs-128.test.ts, tests/ingest/vendor-*.tcs-128.test.ts, tests/cli/check-coverage.tcs-32.test.ts, tests/cli/stack.tcs-125.test.ts, tests/mcp/stack-check.tcs-125.test.ts, tests/watch/stack.tcs-125.test.ts, tests/worker/migrations.tcs-1.test.ts, tests/docs/*.

## QA screens

- `POST https://tocsin.sh/v1/check` with nginx 1.20.0: expect `partial_coverage` and `complete: false` for `f5:nginx` (no browser; curl).
- `GET https://tocsin.sh/v1/status`: expect `product_coverage` with 20+ products at `complete: false`, and `last_index_at` / `last_index_entries` on the 3 vendor sources after one tick.
- No browser screen changes.

## Design collision check (BH-5791)

Checked 12 listed and 0 derived symbols against main 8a9cf81a0bac..8a9cf81a0bac and 1 open PRs.
- `POST /v1/check` (function, listed): PR #141 00302543fb3c, (text match). Resolution: combine.
- `GET /v1/status` (function, listed): PR #141 00302543fb3c, (text match). Resolution: combine.

## Size

FILES: 7
LINES: 170
DIFF_KB: 45

KIND: bug
SIZE: M
