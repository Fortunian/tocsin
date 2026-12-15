# TCS-124 plan: product namespace tracer for 20 products

Already on main: no. `git log origin/main --since=2026-12-15T02:20:34Z` shows TCS-126, TCS-130 and TCS-111 only; none adds `product_catalog`, `cvelist` or the `dotted` comparator. Prior attempts 202612150330 and 202612150822 were refused by pr-self-check (test-ownership). Cause: the diff changed 6 tests of other tickets with no TEST-CHANGE line. Each change is a real premise change (a new source row, a new registry key, a derived ecosystem set). This plan declares all 6 in the Tests-that-must-change section and requires the PR body to carry them.

## Spec changes from comments
- 7721003881, liorwn: adds rollout rules: product rows use `ecosystem='product'` and `component='vendor:product'`; `source_id=CVE|vendor:product`; catalog-driven writes; unresolved products in `skipped`; free-text ranges stored as "may affect you"; bounded `withD1Retry` writes and a `config_json` write cap; generators only; fetch a real feed fixture first. Delivered by T1-T7.
- 7729197435, board-harness-board: no scope change; second test-ownership refusal (6 undeclared test edits). T8 declares them.
- 7724085866, board-harness-board: no scope change; first test-ownership refusal. T8 handles it.

## Scope
Add catalog tables and 20 seeded products, a `cvelist` delta ingester, an optional advisory `product` field, a `dotted` comparator, product checks in `POST /v1/check`, and the requested seams. No watch lists, alerts, OS, appliance or NVD CPE data.

## Tasks
T1. Fetch the live `CVEProject/cvelistV5` release/delta once. Record its URL and format in the PR body. Save one real record and a reduced fixture with 2 catalog products, 1 outside product and one free-text version under `tests/fixtures/cvelist/`. Take catalog vendor/product strings from real CVE records.
VALIDATE: `test -s tests/fixtures/cvelist/delta.json && grep -q CVE- tests/fixtures/cvelist/delta.json`
SATISFIES: "Take the vendor and product strings from real CVE records".

T2. Add `migrations/0039_product_catalog.sql`: create `product_catalog` and `product_aliases`, index `idx_product_aliases_product_id`, seed 20 products, aliases including `postgres`, comparator `dotted`, seed `sources('cvelist')` with `coverage_since`, cursor and `max_writes_per_tick` in `config_json`, and settings rows for ecosystem names if needed. Add a per-migration file under `tests/worker/migrations.d/` and update RETENTION docs.
VALIDATE: `npm test -- tests/worker/migrations.tcs-1.test.ts tests/check/product.tcs-124.test.ts`
SATISFIES: Migration, seed 20 products, sources row, `docs/RETENTION.md`.

T3. Add `src/ingest/cvelist.ts` and register `cvelist` in `defaultRegistry`. Read only the delta after the stored cursor. Resolve `affected.vendor/product` through enabled catalog rows. Map `lessThan`→`introduced`/`fixed`, `lessThanOrEqual`→`last_affected`, `version`→exact or affected. Write with `upsertAdvisory`, batches through `withD1Retry`, and stop at the config cap. Store unparseable versions with an unknown range and warning.
VALIDATE: `npm test -- tests/ingest/cvelist.tcs-124.test.ts`
SATISFIES: "New source `cvelist`" and the 2-row, idempotent, range and free-text tests.

T4. Add optional `product {vendor, product, cpe?}` to `schema/advisory.v1.json`; run `npm run gen:schema`.
VALIDATE: `npm run gen:schema && npm test -- tests/schema`
SATISFIES: "`schema/advisory.v1.json`: one optional object `product`".

T5. Add `src/check/match/dotted.ts` and `COMPARATORS.dotted`; let product candidates use the comparator named by the catalog row.
VALIDATE: `npm test -- tests/check/product.tcs-124.test.ts`
SATISFIES: "Comparator `dotted`" and "The catalog row names the comparator".

T6. In `src/routes/check.ts` and the check runner, accept `{ecosystem:"product"}`. Resolve each name with one indexed alias read (`alias IN (...)` plus `product_catalog` primary key), then use the unchanged candidate query with component `vendor:product`. Return unknown names as `skipped` reason `unknown_product`. Add product coverage from `cvelist.coverage_since`.
VALIDATE: `npm test -- tests/check/product.tcs-124.test.ts tests/routes/check-plan.tcs-124.test.ts`
SATISFIES: "`POST /v1/check` accepts" product requests, alias resolution, `unknown_product`, coverage.

T7. Seams and surfaces: split migration and source lists into `tests/worker/migrations.d/*` and `tests/worker/sources.d/*`; derive `KNOWN_ECOSYSTEMS` from `COMPARATORS` plus DB-driven setting/catalog ecosystems with the current set as fallback; create empty `vendor-fortinet.ts`, `vendor-cisco.ts`, `vendor-paloalto.ts`, `nvd-cpe.ts`; add docs fragments; update sources for `llms.txt`, MCP `tocsin_check` and skills, then run `npm run gen:docs` and `npm run gen:skills`.
VALIDATE: `npm run gen:docs && npm run gen:skills && npm test -- tests/worker/migrations.tcs-1.test.ts tests/watch/known-ecosystems.tcs-124.test.ts`
SATISFIES: "Seams for the later waves" and "Surfaces ... through the generators".

T8. Change other tickets' tests only where this ticket changes their premise, with the minimum edit. Copy each line of the Tests-that-must-change section into the PR body as a TEST-CHANGE line. New cases go only in TCS-124 files. In `watchlists-limits.tcs-8`, replace the now-known `Maven` with `NoSuchEco` (no comparator, no DB row); keep the unknown-ecosystem assertion.
VALIDATE: `/root/harness/bin/pr-self-check.sh` reports no test-ownership finding, and `npm test -- tests/cron/run.tcs-2.test.ts tests/routes/site-freshness.tcs-35.test.ts tests/routes/site-plan.tcs-10.test.ts tests/routes/site.tcs-10.test.ts tests/routes/status-ledger.tcs-50.test.ts tests/routes/watchlists-limits.tcs-8.test.ts` passes.
SATISFIES: "Seed its `sources` row and register it in `defaultRegistry`" and "make `KNOWN_ECOSYSTEMS` ... derive from the comparator map"; refusal in comment 7729197435.

T9. After deploy, probe nginx and status.
VALIDATE: `curl -s -X POST https://tocsin.sh/v1/check -H 'content-type: application/json' -d '{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.0.0"}]}'` shows a CVE and fixed version; `curl -s https://tocsin.sh/v1/status` shows recent `cvelist.last_ok_at`.
SATISFIES: "After deploy" acceptance test.

## Files to touch
- migrations/0039_product_catalog.sql
- src/ingest/cvelist.ts
- src/ingest/registry.ts
- src/ingest/vendor-fortinet.ts
- src/ingest/vendor-cisco.ts
- src/ingest/vendor-paloalto.ts
- src/ingest/nvd-cpe.ts
- schema/advisory.v1.json
- src/check/match/dotted.ts
- src/check/match/index.ts
- src/check/candidates.ts
- src/check/run.ts
- src/check/coverage.ts
- src/routes/check.ts
- src/watchlists/filter.ts
- src/routes/discovery.ts
- MCP/skill source files located by `rg tocsin_check` (no hand edit of generated output)
- docs/RETENTION.md
- docs/api/sources/cvelist.md and one docs fragment per later wave
- tests/worker/migrations.tcs-1.test.ts
- tests/cron/run.tcs-2.test.ts
- tests/routes/site-freshness.tcs-35.test.ts
- tests/routes/site-plan.tcs-10.test.ts
- tests/routes/site.tcs-10.test.ts
- tests/routes/status-ledger.tcs-50.test.ts
- tests/routes/watchlists-limits.tcs-8.test.ts
- tests/worker/migrations.d/*.txt
- tests/worker/sources.d/*.txt
- tests/fixtures/cvelist/*
- tests/ingest/cvelist.tcs-124.test.ts
- tests/check/product.tcs-124.test.ts
- tests/routes/check-plan.tcs-124.test.ts
- tests/watch/known-ecosystems.tcs-124.test.ts
- generated outputs from `gen:schema`, `gen:docs`, `gen:skills`

## Tests that must change
- `tests/worker/migrations.tcs-1.test.ts`: the ticket changes exact inline migration and source lists into per-file lists, while keeping the missing-entry failure.
- `tests/cron/run.tcs-2.test.ts`: `defaultRegistry` gets an 11th ingester, `cvelist`.
- `tests/routes/site-freshness.tcs-35.test.ts`: the source count goes from 10 to 11 (`cvelist`).
- `tests/routes/site-plan.tcs-10.test.ts`: the `sources` table goes from 12 to 13 rows (`cvelist`).
- `tests/routes/site.tcs-10.test.ts`: the public source list gains `cvelist`.
- `tests/routes/status-ledger.tcs-50.test.ts`: `/v1/status` lists 11 sources, not 10.
- `tests/routes/watchlists-limits.tcs-8.test.ts`: `KNOWN_ECOSYSTEMS` derives from `COMPARATORS`, so `Maven` is now known; the unknown-ecosystem case uses `NoSuchEco`.

```pr-body-requires
TEST-CHANGE: tests/cron/run.tcs-2.test.ts <- T8
TEST-CHANGE: tests/routes/site-freshness.tcs-35.test.ts <- T8
TEST-CHANGE: tests/routes/site-plan.tcs-10.test.ts <- T8
TEST-CHANGE: tests/routes/site.tcs-10.test.ts <- T8
TEST-CHANGE: tests/routes/status-ledger.tcs-50.test.ts <- T8
TEST-CHANGE: tests/routes/watchlists-limits.tcs-8.test.ts <- T8
TEST-CHANGE: tests/worker/migrations.tcs-1.test.ts <- T7
```

## Verify (run, not edited)
- `npm run typecheck`
- `npm test`
- `/root/harness/bin/pr-self-check.sh`

## Shared files
- `tests/worker/migrations.tcs-1.test.ts`: the ticket requires the split; later entries go to folders.
- `docs/RETENTION.md`: required by ticket; add one sorted line per table until a folder exists.
- `src/ingest/registry.ts`, `src/check/match/index.ts`: required registration points.
- `src/check/coverage.ts`: product coverage must join the existing coverage builder that every check response uses; a new file cannot add a branch to that one function.

## Sibling claims (not touched)
- No claim files were present at planning time.

## Tables looked at
- `sources`: source rows, not products or aliases.
- `settings`: knobs, not keyed reference products with aliases.
- `advisories`: advisory facts, not the catalog that gates ingestion.
- `watchlist_dependencies`: user stack data, not global product identity.
Area file: migrations are one file per change; the new models belong to the product catalog area.

## Changed symbols
- format `schema/advisory.v1.json product`: adds optional product object.
- format `sources.cvelist config_json`: adds cursor and per-tick cap.
- function `defaultRegistry`: adds `cvelist`.
- function `COMPARATORS`: adds `dotted`.
- function `KNOWN_ECOSYSTEMS`: becomes derived from comparators and DB data.
- route `POST /v1/check`: accepts product dependencies.

## Performance and iron laws
Reads: one alias read per check request; one existing candidate read; coverage reads `sources`. Alias and candidate reads run after resolution; independent coverage read may run in parallel. Expected 3 statements. Indexes: `product_aliases` primary key and `idx_advisories_component_ecosystem`. No screen and no loading skeleton. Product catalog: 20 rows; aliases about 100 rows; advisories plan for about 180K rows in 12 months. Retention: fixed reference rows, no delete job. RLS: D1, not Supabase. No metered API call. No LLM text. Payload stays bounded by existing check limits. Sortable tables, cards, drill-down: no UI table is added.

## ASSUMPTIONS
- The CVE List delta format may differ; use the nearest official CVEProject release file and record it in the PR body.
- `KNOWN_ECOSYSTEMS` keeps the current public set plus `product`; other comparator names are not exposed until DB settings list them.
- Free-text versions produce an OSV affected entry with no comparable range and `database_specific.version_text`; the check reports it as possibly affected through existing unknown-range handling or a product warning.

## Failure modes
- Decision rule: n/a — no path under bin/ or worker/.
- Exit paths: n/a — no path under bin/ or worker/.
- Writer/reader round-trip: n/a — no path under bin/ or worker/.
- Alert or freeze blast radius: n/a — no path under bin/ or worker/.
- Defaults in prod: n/a — no path under bin/ or worker/.
- Status evidence: n/a — no path under bin/ or worker/.

## System invariants
- Cursor state is in `sources.cvelist.config_json`, updated only after a successful bounded batch; advisory dedup is `(source, source_id)` with `CVE|vendor:product`.
- Success records rows and moves the cursor; failure marks the source failed and keeps the cursor; disabled catalog products write nothing.
- Negative matcher cases: outside product, disabled product, vendor-only match, product-only match, case variants not in aliases, free text.
- Neighbor interactions: KEV joins by `cve_primary`; dependency matching keeps `(ecosystem,name)` shape; cron uses the registry cap and `withD1Retry`.

## Requirements coverage
| Requirement | Task | Test |
|---|---|---|
| "`product_catalog`" fields | T2 | migrations.tcs-1 + product.tcs-124 |
| "`product_aliases`" and "index on `product_id`" | T2 | check-plan.tcs-124 |
| "Seed 20 products with aliases" | T1,T2 | product.tcs-124 |
| "New source `cvelist`" delta/cursor/upsert | T3 | cvelist.tcs-124 |
| "`schema/advisory.v1.json`: one optional object `product`" | T4 | tests/schema |
| "Comparator `dotted`" | T5 | product.tcs-124 |
| "`POST /v1/check` accepts" product | T6 | product.tcs-124 |
| "Seams for the later waves" | T7 | migrations.tcs-1 + known-ecosystems.tcs-124 |
| "Surfaces" via generators | T7 | gen commands |
| "After deploy" | T9 | live curl |

## Acceptance tests
- `tests/ingest/cvelist.tcs-124.test.ts`: 2 catalog rows from 3 products; second run 0 writes; `lessThan` maps to introduced/fixed; free text stores unknown range plus warning.
- `tests/check/product.tcs-124.test.ts`: `postgres` alias resolves; affected version returns fixed version; fixed version does not return; unknown product gives `unknown_product`.
- `tests/routes/check-plan.tcs-124.test.ts`: 130K advisories plus 50K product rows; alias and candidate plans use indexes and no table scan.
- `tests/worker/migrations.tcs-1.test.ts`: a migration with no folder entry still fails.
- `tests/watch/known-ecosystems.tcs-124.test.ts`: derived set includes old values and DB-driven `product`.

## QA screens
- No browser screen. Probe `POST /v1/check` and `/v1/status`.
- Regression risk: `tests/check/*`, `tests/routes/check-plan.tcs-9.test.ts`, `tests/ingest/*`, `tests/watch/*`, generator tests.

KIND: feature

## Design collision check (BH-5791)

Checked 6 listed and 0 derived symbols against main 02bc2a427932..02bc2a427932 and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 17
LINES: 650
DIFF_KB: 180
SIZE: L
