# Plan (r2): TCS-129 (TCS-123.6) NVD cross-check, history backfill, catalog growth, launch gates, site

Base: origin/main 8a9cf81. Blocked-by #125 (merged 696c80d) and #128 (merged 8a9cf81): both closed.
ALREADY ON MAIN: no. `src/ingest/nvd-cpe.ts` is the empty seam from 00247ea (TCS-124, "Empty on purpose: no sources row, not in defaultRegistry"). No product backfill route, no `cov-product` check, no infrastructure site section exist on main.

## Spec changes from comments
- IC_kwDOVS0v0s8AAAABzDUzAg (#issuecomment-7721005826), liorwn: ADDS the rollout design rules (no new matcher; one row per CVE×product with `source_id = <CVE>|<vendor:product>`; catalog-driven writes; unresolvable versions stored as "check the advisory"; 30-day age rule unchanged; withD1Retry + per-tick write cap in config_json; backfill through the Actions import route; generators only; real fixture under `tests/fixtures/<source>/`). Delivered by T1, T2, T3, T6. Nothing in the body is narrowed or reversed.
- IC_kwDOVS0v0s8AAAABzTtg1w (#issuecomment-7738187991), board-harness-board: status note only (build r1 refused on test-ownership). No scope change; this plan r2 adds the TEST-CHANGE lines.

## Scope
1. `nvd-cpe` source: NVD CVE API 2.0 by `lastModStartDate`/`lastModEndDate` window; keeps CPE configuration bounds for enabled catalog products only; merges into the advisory of the same CVE and product.
2. History backfill (CVE List v5 full set) through the Actions import route; the 30-day age rule blocks alerts.
3. Catalog growth to about 150 products as DB rows.
4. `scripts/launch-check.sh`: `cov-product`, stack smoke, vendor source > 48 h fails.
5. Site: landing section + docs page "Tocsin for infrastructure", README, `llms.txt`.
6. Optional: endoflife.date EOL advisories. Not planned (ASSUMPTIONS A5).

## Tasks

### T0 Fixture capture
Fetch once `https://services.nvd.nist.gov/rest/json/cves/2.0?lastModStartDate=…&lastModEndDate=…&resultsPerPage=5` and one single CVE with `versionStartIncluding`/`versionEndExcluding` (for example CVE-2021-23017 f5:nginx). Store as `tests/fixtures/nvd-cpe/window.json` and `tests/fixtures/nvd-cpe/cve-2021-23017.json`, with the URL and fetch date in `tests/fixtures/nvd-cpe/README.md`. Record a real CVE List v5 bulk zip URL (`https://github.com/CVEProject/cvelistV5/releases` "all_CVEs_at_midnight") in the same README. If a shape differs, say so in the PR body.
VALIDATE: `jq '.vulnerabilities[0].cve.configurations[0].nodes[0].cpeMatch[0].criteria' tests/fixtures/nvd-cpe/cve-2021-23017.json` prints a `cpe:2.3:a:f5:nginx:` string.
SATISFIES: comment rule "Each wave starts by fetching its live upstream feed once and recording the real URL, format and one real fixture".

### T1 nvd-cpe ingester (`src/ingest/nvd-cpe.ts`, migration `migrations/0043_nvd_cpe_catalog.sql` source row, `src/ingest/registry.ts` one import line)
- Pure `cpeRanges(cve, configurations, enabledIds)`: walk `configurations[].nodes[].cpeMatch[]` where `vulnerable = true`; parse `cpe:2.3:<part>:<vendor>:<product>:<version>`; keep only `vendor:product` in `enabledIds`. Map `versionStartIncluding`→`introduced`, `versionEndExcluding`→`fixed`, `versionEndIncluding`→`last_affected`, `versionStartExcluding`→ introduced-with-exclusion is not expressible in OSV: store as "check the advisory" (no range). A single exact version (`version` not `*`/`-`) → `{introduced: v, last_affected: v}`. No bound and `*` → "check the advisory", never dropped.
- Merge: for each product, read the advisory with `source_id = <CVE>|<vendor:product>` (any source) through the existing `(source, source_id)`/`cve_primary` lookup in `upsert.ts`; append NVD ranges to `doc_json.affected[]` with `appendSource`, then `upsertAdvisory(db, doc, {source:"nvd-cpe", source_id})`. A CVE+product with no advisory yet creates one (`ecosystem='product'`, `component='<vendor>:<product>'`).
- Dedup before spend: cursor `config_json.cursor` (lastModified high-water mark, set only after the page writes); per-CVE marker KV `nvdcpe:seen:<CVE>` = NVD `lastModified`; a CVE whose `lastModified` equals the marker is skipped with 0 writes. Window queries are the only NVD calls; a second run with an unchanged window makes 0 calls because the cursor moved past it (window start = cursor; if cursor ≥ now − `min_window_minutes`, no call).
- Rate: `NVD_API_KEY?.trim()` → `max_requests_with_key` (fallback 50) else `max_requests_without_key` (fallback 5); `apiKey` header only when set. Knobs in config_json with code fallbacks naming the row: `api_base`, `max_requests_*`, `results_per_page` (2000), `max_window_days` (120, NVD limit), `max_writes_per_tick` (200), `min_window_minutes` (30).
- All writes through `withD1Retry` in bounded batches; write cap stops the tick and leaves the cursor at the last fully written CVE.
- Migration 0043: `INSERT OR IGNORE INTO sources (id, kind, enabled, config_json, coverage_since) VALUES ('nvd-cpe','nvd-cpe',1,'{"cursor":"<fixture date>","max_writes_per_tick":200}', …)`. No new table.
- `.env.example`: already lists `NVD_API_KEY`; extend its comment to name `nvd-cpe`.
VALIDATE: `npx vitest run tests/ingest/nvd-cpe.tcs-129.test.ts`
SATISFIES: Scope item 1 and acceptance test `tests/ingest/nvd-cpe.tcs-NN.test.ts`.

### T2 Catalog growth (`migrations/0044_product_catalog_growth.sql`)
`INSERT OR IGNORE` about 130 rows into `product_catalog` (to ~150 with the existing ~20 + appliances) and their aliases (catalog id, the common typed names). Source list: the top `vendorProject:product` pairs by count in the CISA KEV catalog (fetched once, counts quoted in the migration header) mapped to their NVD CPE `vendor:product`, plus the common self-hosted set (traefik, caddy, tomcat, wordpress, nextcloud, keycloak, minio, etcd, consul, nomad, zabbix, prometheus, …). Each id is verified against a real NVD CPE string; ids that cannot be verified are left out. `family` and `comparator` use names already in the comparator map (`src/check/match/index.ts`); no new comparator. Products with no comparator fit → `enabled = 0` row is not added (left out, listed in PR body).
VALIDATE: `npx vitest run tests/ingest/catalog-growth.tcs-129.test.ts` (count of enabled rows ≥ 140; every comparator is in the comparator map; every id matches `^[a-z0-9_.-]+:[a-z0-9_.+-]+$`; every row has its self alias).
SATISFIES: Scope item 3 "Catalog growth to about 150 products as DB rows".

### T3 Product history backfill (`src/routes/internal-import-product.ts` new, `src/app.ts` one route line, `scripts/backfill/cvelist-import.mjs` new, `.github/workflows/backfill-product.yml` new)
- New route `POST/GET /v1/internal/import-product` behind the same IMPORT_TOKEN middleware as `internal-import.ts` (reuse its exported auth and `BACKFILL_*_SQL`, backfill row keyed `ecosystem = 'product'`). Body: CVE 5 records; each runs through the exported cvelist normalizer (`cvelist.ts` resolve + `rangesOf`) and `upsertAdvisory` with source `cvelist`, so it is idempotent on `(source, source_id)` and catalog-driven. Batch caps read `import.max_batch` / `import.max_body_bytes` settings.
- Script downloads the cvelistV5 bulk zip in Actions and posts in batches; resumable via the backfill row `last_id`.
- No alerts: the import path writes advisories only. Delivery rows come from `dependency-match.ts`, which drops events older than `webhooks.max_event_age_days` (30). Imported rows carry the record's own `published_at`, so they are past the rule. Test proves it.
VALIDATE: `npx vitest run tests/watch/stack-backfill.tcs-129.test.ts tests/routes/internal-import-product.tcs-129.test.ts`
SATISFIES: Scope item 2 and acceptance test "importing 1,000 old product advisories makes 0 delivery rows for an existing stack list".

### T4 launch-check gates (`scripts/launch-check.sh`)
- `cov-product` (under COVERAGE_CHECK=1): reads `GET /v1/status` product coverage (enabled catalog ids with ≥1 advisory). Fails and names the products with no coverage row. If `/v1/status` lacks a per-product field, add `products: {enabled, covered, uncovered_sample[]}` to the status payload (`src/routes/status.ts`) from one aggregate query `SELECT c.id FROM product_catalog c WHERE c.enabled=1 AND NOT EXISTS (SELECT 1 FROM advisories a WHERE a.ecosystem='product' AND a.component=c.id)` — one EXISTS seek per catalog row (≤150 rows, uses the existing `(ecosystem, name/component)` index), KV-cached with the status cache.
- `stack-smoke`: `POST /v1/check` `{"ecosystem":"product","name":"nginx","version":"1.20.0"}` lists CVE-2021-23017.
- `vendor-age`: any source whose kind is a vendor source (cvelist, nvd-cpe, vendor-fortinet/cisco/paloalto) with `last_ok_at` older than `VENDOR_MAX_AGE_HOURS` (default 48) fails.
VALIDATE: `npx vitest run tests/launch/launch-check.tcs-129.test.ts`
SATISFIES: Scope item 4 and acceptance test "`cov-product` fails when one enabled product has no coverage row and passes when all have one".

### T5 Site and docs (`site/infrastructure.ts` new, `site/landing.ts` one section, `src/routes/site.ts` one route, `docs/INFRASTRUCTURE.md` new, `scripts/gen-docs.mjs` one entry, generated `site/infrastructure.generated.ts`, `README.md`, `llms.txt` source in `src/routes/discovery.ts`)
Landing section "Tocsin for infrastructure": one paragraph + curl example of a stack list; link to `/docs/infrastructure`. Docs page generated from `docs/INFRASTRUCTURE.md` by `npm run gen:docs`. Mobile: flex, wide `<pre>` scrolls in its own `overflow-x:auto`. Text is factual and links sources (NVD, CVE List v5, KEV).
VALIDATE: `npx playwright test tests/e2e/site-infrastructure.tcs-129.spec.ts` and `npx vitest run tests/routes/site-infrastructure.tcs-129.test.ts`
SATISFIES: Scope item 5 and "Site test: the new section is visible (`toBeVisible()`) at 1440 and 390 px".

### T6 Generators and docs
Run `npm run gen:docs`, `gen:skills`, `gen:schema`; add `docs/RETENTION.md`? No new table, so no retention line. Add one `docs/recent-changes`-style note only if the repo has a folder (it does not; skip).
VALIDATE: `npm run gen:docs && git diff --exit-code site/docs.generated.ts` after commit.
SATISFIES: comment rule "updates its own user-facing surfaces through the generators".

## Files to touch
- src/ingest/nvd-cpe.ts
- src/ingest/registry.ts
- src/ingest/cvelist.ts (export the normalizer only, if not exported)
- src/routes/internal-import-product.ts
- src/app.ts
- src/routes/status.ts
- src/routes/site.ts
- src/routes/discovery.ts
- migrations/0043_nvd_cpe_catalog.sql
- migrations/0044_product_catalog_growth.sql
- scripts/backfill/cvelist-import.mjs
- .github/workflows/backfill-product.yml
- scripts/launch-check.sh
- scripts/gen-docs.mjs
- site/infrastructure.ts
- site/infrastructure.generated.ts
- site/landing.ts
- docs/INFRASTRUCTURE.md
- README.md
- .env.example
- tests/fixtures/nvd-cpe/window.json, tests/fixtures/nvd-cpe/cve-2021-23017.json, tests/fixtures/nvd-cpe/README.md
- tests/ingest/nvd-cpe.tcs-129.test.ts
- tests/ingest/catalog-growth.tcs-129.test.ts
- tests/watch/stack-backfill.tcs-129.test.ts
- tests/routes/internal-import-product.tcs-129.test.ts
- tests/launch/launch-check.tcs-129.test.ts
- tests/routes/site-infrastructure.tcs-129.test.ts
- tests/e2e/site-infrastructure.tcs-129.spec.ts

- tests/check/product.tcs-124.test.ts, tests/cron/run.tcs-2.test.ts, tests/routes/site-freshness.tcs-35.test.ts, tests/routes/site-plan.tcs-10.test.ts, tests/routes/site.tcs-10.test.ts, tests/routes/status-ledger.tcs-50.test.ts, tests/routes/status-live.tcs-111.test.ts (count premise updates only, see Tests that must change)

## Verify (run, not edited)
- npm run typecheck
- npx vitest run tests/worker/migrations.tcs-1.test.ts
- npx vitest run tests/ingest/registry.tcs-113.test.ts
- npx vitest run tests/ingest/cvelist.tcs-124.test.ts
- npx vitest run tests/routes/internal-import.tcs-32.test.ts
- npx vitest run tests/launch/launch-check.tcs-14.test.ts
- npx vitest run tests/launch/launch-check.tcs-91.test.ts
- npx vitest run tests/launch/launch-check.tcs-111.test.ts
- npx vitest run tests/launch/launch-check.tcs-130.test.ts
- npx vitest run tests/launch/launch-coverage.tcs-32.test.ts
- npx playwright test tests/e2e/site.spec.ts

## Shared files
- src/ingest/registry.ts: one import + one entry, sorted place; the registry is the only wiring point.
- src/app.ts, src/routes/site.ts: one route line each.
- src/site/data.ts (hotspot) is NOT touched.
- README.md: one short section.
- `scripts/launch-check.sh`: the launch-check gates live in this one script that CI runs; the new `cov-product`, stack-smoke and vendor-age checks must be added there, a new file would not run.
- `docs/RETENTION.md`: not edited; the plan only checks it and adds no line, because this change adds no table.
- `tests/worker/migrations.tcs-1.test.ts`: not edited; run only as a regression check.
- `tests/launch/launch-check.tcs-91.test.ts`: not edited; run only as a regression check. New tests go in the new file `tests/launch/launch-check.tcs-129.test.ts`.
- `tests/launch/launch-check.tcs-111.test.ts`: not edited; run only as a regression check. New tests go in `tests/launch/launch-check.tcs-129.test.ts`.

## Tests that must change
- `tests/check/product.tcs-124.test.ts`: catalog count rises from 20 to about 168 enabled products (Scope item 3, migration 0044).
- `tests/cron/run.tcs-2.test.ts`: defaultRegistry gains the `nvd-cpe` ingester (Scope item 1).
- `tests/routes/site-freshness.tcs-35.test.ts`: the source count on the freshness line rises by 1 (nvd-cpe row).
- `tests/routes/site-plan.tcs-10.test.ts`: the sources table rises by 1 row (nvd-cpe), and the site loader reads products (+1 statement).
- `tests/routes/site.tcs-10.test.ts`: the public source list gains `nvd-cpe`.
- `tests/routes/status-ledger.tcs-50.test.ts`: the status source count rises by 1 (nvd-cpe).
- `tests/routes/status-live.tcs-111.test.ts`: the live status source count rises by 1 (nvd-cpe).

## PR body requires
```pr-body-requires
TEST-CHANGE: tests/check/product.tcs-124.test.ts <- Tests that must change
TEST-CHANGE: tests/cron/run.tcs-2.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/site-freshness.tcs-35.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/site-plan.tcs-10.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/site.tcs-10.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/status-ledger.tcs-50.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/status-live.tcs-111.test.ts <- Tests that must change
## ASSUMPTIONS <- plan ASSUMPTIONS section
```

## Changed symbols
- function `cpeRanges` (new, nvd-cpe.ts): CPE configurations → OSV ranges per enabled product.
- format `sources` row `nvd-cpe` config_json: new keys listed in T1.
- route `POST /v1/internal/import-product`, `GET /v1/internal/import-product`: new.
- verb `launch-check.sh` checks `cov-product`, `stack-smoke`, `vendor-age`: new.
- format `/v1/status` body: adds `products` object (additive). callers: left alone: existing fields unchanged.
- route `GET /docs/infrastructure`: new.

## Failure modes
- Decision rule (CPE → range): cases: start-incl+end-excl → introduced/fixed; end-incl only → introduced 0 + last_affected; exact version → single version; `*` no bounds → "check the advisory"; `vulnerable:false` (platform CPE, e.g. `o:linux:linux_kernel` as running-on) → ignored; product outside catalog → nothing; disabled catalog row → nothing; `cpe:2.3:h:` hardware part for an appliance id → kept only if id enabled; CPE on page 2 of the window → read (pagination by `startIndex`). Source: fixtures (live) + assumed for disabled row. Test: nvd-cpe.tcs-129 table test.
- Exit paths: write cap reached → cursor at last full CVE, outcome ok with `capped`; NVD 403/429/5xx → error outcome, cursor unchanged, request budget counted; format error → error, cursor unchanged. Test: nvd-cpe.tcs-129 "cap keeps cursor", "503 keeps cursor".
- Writer/reader round-trip: nvd-cpe writes `doc_json.affected[]` OSV ranges; reader is `candidates.ts` + comparator. Test: written fixture row is returned by `/v1/check` product nginx 1.20.0.
- Alert or freeze blast radius: no new alert. New launch-check failures: worst case first run fails `cov-product` for every newly seeded product without data until backfill runs; scope is the nightly launch-check only (no page, no prod freeze). Default COVERAGE_CHECK stays as today.
- Defaults in prod: `max_writes_per_tick` 200 (cvelist's value, D1 load rule); NVD request caps from the NVD public limit; `VENDOR_MAX_AGE_HOURS` 48 (ticket number).
- Status evidence: `cov-product` ok only when uncovered count = 0 from the live status payload; nightly `launch-check` green after deploy is the ticket's post-deploy check.

## ASSUMPTIONS
- A1: "merges into the advisory of the same CVE and product" = append NVD ranges to the existing row's `affected[]` and add `nvd-cpe` as a source of it; ranges from the CNA stay. Other reading: NVD overrides CNA ranges. Chosen because it drops no data.
- A2: `versionStartExcluding` has no OSV form; stored as "check the advisory". Other reading: shift to next version (not computable for product versions).
- A3: Backfill uses the cvelistV5 midnight bulk zip and the cvelist normalizer under source `cvelist`. Other reading: a separate `cvelist-backfill` source id; that would duplicate rows on `(source, source_id)`.
- A4: Catalog products whose versioning fits no existing comparator are left out, not added disabled. The total may land under 150 (target ≥ 140); the PR body lists those left out.
- A5: The optional endoflife.date item is not built in this ticket.
- A6: `cov-product` coverage = at least one product advisory for the catalog id. If `/v1/status` already exposes it, T4 adds no status field.

## System invariants
(a) Cross-run state: cursor in `sources.config_json` (operator-knob store already used by cvelist, single scalar, never pruned); per-CVE marker in KV `CURSORS` keyed by CVE with the NVD `lastModified` value (natural key); idempotency on `advisories (source, source_id)` unique key. Backfill progress on `backfill` PK `ecosystem='product'`.
(b) Side effects: NVD call is the only external read. Success → upsert then marker then cursor (write before marker, so a lost write is re-read). Failure → nothing stamped. Not configured key → public rate. No send happens in this ticket; delivery stays with dependency-match and its 30-day rule.
(c) Adversarial negatives for the CPE matcher: platform CPE with `vulnerable:false`; `cpe:2.3:a:nginx:nginx_ui` (prefix of a catalog product must not match `f5:nginx`); vendor match with other product (`apache:tomcat_connectors` vs `apache:tomcat`); `*`-version without bounds must not mark versions clean; CVE REJECTED status → skipped. All in the T1 test.
(d) Neighbors: the `nvd` ingester shares the NVD rate limit (5 req/30 s public, 50 with key). nvd-cpe uses its own knobs: `max_requests_without_key` fallback 1 and `max_requests_with_key` fallback 20, so nvd + nvd-cpe in one tick stays at or under 6 public / 70 keyed calls. An NVD 403/429 is an error outcome with the cursor unchanged, and the next tick retries. The KEV pass flags new rows through `cve_primary` with no code change. The cvelist cron and the backfill both upsert `cvelist` rows idempotently on (source, source_id). The workflow concurrency group `backfill-product` stops two runs from overlapping.

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "`nvd-cpe` source … by `lastModStartDate` window" | T1 | src/ingest/nvd-cpe.ts | tests/ingest/nvd-cpe.tcs-129.test.ts (window URL params) |
| "`versionStartIncluding`, `versionEndExcluding` … become `introduced` / `fixed`" | T1 | src/ingest/nvd-cpe.ts | nvd-cpe.tcs-129 range case |
| "for enabled catalog products only" / "product outside the catalog writes nothing" | T1 | nvd-cpe.ts | nvd-cpe.tcs-129 out-of-catalog case |
| "merges into the advisory of the same CVE and product" | T1 | nvd-cpe.ts | nvd-cpe.tcs-129 merge case (one row, two sources) |
| "a persisted cursor and a per-CVE marker" / "second run makes 0 NVD calls" | T1 | nvd-cpe.ts | nvd-cpe.tcs-129 second-run fetch count 0 |
| "works without `NVD_API_KEY` … uses the key when set; `.env.example` lists it" | T1 | nvd-cpe.ts, .env.example | nvd-cpe.tcs-129 header present/absent |
| "History backfill … CVE List v5 full set through the Actions import route" | T3 | internal-import-product.ts, cvelist-import.mjs, backfill-product.yml | internal-import-product.tcs-129 |
| "The 30-day age rule keeps the backfill from sending alerts" | T3 | (no code change) | tests/watch/stack-backfill.tcs-129.test.ts: 1,000 imports → 0 delivery rows |
| "Catalog growth to about 150 products as DB rows" | T2 | migrations/0044 | catalog-growth.tcs-129 |
| "`cov-product` (every enabled catalog product has coverage)" | T4 | launch-check.sh, status.ts | launch-check.tcs-129 fail/pass |
| "stack smoke check (a pinned old version returns a known advisory)" | T4 | launch-check.sh | launch-check.tcs-129 stack-smoke |
| "a vendor source older than 48 hours fails the check" | T4 | launch-check.sh | launch-check.tcs-129 vendor-age 49 h fail / 47 h pass |
| "landing section and a docs page 'Tocsin for infrastructure'" | T5 | site/landing.ts, site/infrastructure.ts | site-infrastructure.tcs-129 (vitest + playwright) |
| "checked at 1440 and 390 px, no horizontal body scroll" | T5 | site files | e2e spec: scrollWidth ≤ clientWidth at 390 |
| "README and `llms.txt` name the capability" | T5 | README.md, discovery.ts | site-infrastructure.tcs-129 llms.txt contains "infrastructure" |
| "nightly `launch-check` run is green" | post-deploy | — | manual: Actions launch-check run |
| Optional EOL advisories | not built (A5) | — | — |

## Acceptance tests
- tests/ingest/nvd-cpe.tcs-129.test.ts (vitest, D1 local + fake fetch seam): range mapping table; out-of-catalog writes 0 rows; merge yields 1 row with sources cvelist+nvd-cpe; second run 0 fetches; key header present only with key; cap keeps cursor; 503 keeps cursor; adversarial negatives (c).
- tests/ingest/catalog-growth.tcs-129.test.ts: enabled count ≥ 140; comparators valid; self alias per row.
- tests/routes/internal-import-product.tcs-129.test.ts: 401 without token; batch imports idempotent (second post: 0 imported); out-of-catalog skipped.
- tests/watch/stack-backfill.tcs-129.test.ts: existing stack list with nginx 1.20.0; import 1,000 old product advisories; run dependency-match; deliveries count 0.
- tests/launch/launch-check.tcs-129.test.ts: local worker stub; cov-product fails naming the uncovered id, passes when all covered; stack-smoke; vendor-age 49 h fails, 47 h passes.
- tests/routes/site-infrastructure.tcs-129.test.ts: `/` has the section; `/docs/infrastructure` 200; `/llms.txt` names it.
- tests/e2e/site-infrastructure.tcs-129.spec.ts: section `toBeVisible()` at 1440 and 390; no horizontal body scroll at 390.
Regression risk: tests/ingest/cvelist.tcs-124.test.ts, tests/ingest/registry.tcs-113.test.ts, tests/routes/internal-import.tcs-32.test.ts, tests/worker/migrations.tcs-1.test.ts, tests/launch/launch-check.tcs-*.test.ts, tests/e2e/site.spec.ts, tests/routes/discovery.tcs-*.test.ts.

## QA screens
- `/` : scroll to "Tocsin for infrastructure", click the docs link, at 1440 and 390 px.
- `/docs/infrastructure` : read, copy the curl example, no horizontal scroll at 390 px.
- `/llms.txt` : contains the capability line.

## Entry points
- Landing page: touched (new section with link).
- Docs nav (`/docs`): touched, link to `/docs/infrastructure`.
- llms.txt / MCP discovery text: touched (one line).
- API `/v1/check`, `/v1/products`, stack watch: no change, because new data flows through the existing matcher.

## Build discipline that bites
Real fixture first (T0); no generated file by hand (T5/T6); no backgrounded checks; vendor seam = nvd-cpe.ts only, test fake fetch, 0 real NVD calls in PR suite; additive migrations only, no new table (so no RLS/index/retention work); knobs as config_json/settings rows with fallbacks.

## Tables looked at
- none: this plan adds no table (uses sources, advisories, product_catalog, product_aliases, backfill).

## Iron laws
No UI table, no new table, no metered API (NVD is free; dedup still applied by cursor + marker), no LLM. De-AI: site copy is plain fact with source links.

KIND: feature

## Design collision check (BH-5791)

Checked 6 listed and 0 derived symbols against main 8a9cf81a0bac..8a9cf81a0bac and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 18
LINES: 950
DIFF_KB: 160

SIZE: XL
