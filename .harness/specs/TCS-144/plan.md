# TCS-144 plan: product matching still reads clean; gate history_complete

Ticket: Fortunian/tocsin#144 (label hotfix, ai-build). Blocked-by #140: CLOSED (PR #143 merged as 4b84282).
Thread: 0 comments. The body is the latest word.
Already on main? `git log origin/main --since=2026-12-15T17:41:08Z` shows only 4b84282 (TCS-140, the PR this ticket reviews). None of the 7 items is on main.
Sibling claims: /root/harness/state/claims/tocsin/ is empty.
CodeGraph: NOT AVAILABLE. File set comes from rg and reads of the files the ticket cites.

## Spec changes from comments
none

## Scope
Seven items, one PR (all on the product-match path: ingest -> match -> delivery -> CLI -> history mark).

### T1. CNA aliases for every enabled catalog product (item 1)
- New migration `migrations/0049_cna_aliases.sql`: `INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES ...` with lower-cased `vendor|product` keys in the same form `keysOf` builds (src/ingest/cvelist.ts:105). Strings come from real CVE List records per product (curl|curl, apache|tomcat, palo alto networks|pan-os, cisco|ios xe, vmware|esxi, atlassian|confluence data center / server, jetbrains|teamcity, apache|activemq, gnu|glibc, opencontainers|runc, ... one or more per enabled product). Additive only; product_aliases already exists with its PK (alias) index; no new table, no RLS question (D1).
- New script `scripts/report/cna-alias-coverage.mjs`: reads a CVE List zip or dir, runs `keysOf` against the alias rows (read from D1 via wrangler or from a local migrated DB), prints one line per enabled catalog product: `<product> <records resolved> <cna aliases>`; 0 lines are listed first.
- VALIDATE: `npx vitest run tests/ingest/cvelist-aliases.tcs-144.test.ts`
- SATISFIES: "CNA aliases for every enabled catalog product, as product_aliases rows ... Add a report script that lists, per catalog product, how many CVE List records resolve to it"

### T2. Empty ranges are not stored as ranges (item 2)
- `rangesOf` in src/ingest/cvelist.ts:171: after building each range, compare with `compareDotted` (already imported). If `introduced >= fixed` or `introduced > last_affected`, the entry is not a range: `rangesOf` returns null for that affected entry, so `docsOf` stores it as check_advisory (existing null path, warning line).
- VALIDATE: `npx vitest run tests/ingest/cvelist-ranges.tcs-144.test.ts`
- SATISFIES: "a range whose introduced is not below its fixed (or is above last_affected) is not stored as a range; the advisory falls back to check_advisory"

### T3. Unparseable bounds -> check_advisory; deliver invalid_range (item 3)
- `docsOf`: after resolve, look up the product comparator (extend `CVELIST_SQL.resolve` to also select `c.comparator`; `resolve()` returns `Map<key,{id,comparator}>`; update the one other caller src/routes/internal-import-product.ts). Each bound is checked with `COMPARATORS[comparator].parse` (src/check/match/index.ts); a bound that fails makes that product's ranges null (check_advisory). `9.0.0.M1`, `11.0.0-M1`: extend `src/check/match/dotted.ts` DOTTED regex with an `M<N>` milestone tag ranked below alpha (Tomcat order: 9.0.0.M1 < 9.0.0). `13.x`, `1.22.0-0` stay unparseable -> check_advisory.
- src/queue/dependency-match.ts:183: deliver `r.skipped === "invalid_range"` as `may_affect: true`, same as check_advisory.
- VALIDATE: `npx vitest run tests/ingest/cvelist-ranges.tcs-144.test.ts tests/queue/dependency-match.tcs-144.test.ts`
- SATISFIES: "docsOf validates each bound with the product's comparator ... The dependency-match pass also delivers invalid_range as 'may affect you'. Tomcat milestone versions get real ordering"

### T4. The strip refuses pre-release cuts (item 4)
- src/check/product.ts:36-70: `PRE_RELEASE_TAG` becomes `/rc|alpha|beta|pre|dev|git|(?:^|[^a-z])[ab]\d/i`; the distro-revision strip refuses when the cut part matches it (`2.4.0-0.1.rc1.el9`, `1.25.0-0.rc1.fc40`); the tilde strip cuts only `~bpo`, `~deb`, `~ubuntu`. A refused strip leaves the raw string, so the comparator answers invalid_version (never the release).
- src/check/match/dotted.ts:10: accept `a<N>` and `b<N>` as alpha/beta pre-release tags (`1.25.0b2 < 1.25.0`). Watch the existing post-release letter suffix (`1.1.1w`, `9.3p1`): only `a`/`b` followed by digits map to pre-release; `1.1.1a` (OpenSSL letter release, no digit) stays a suffix.
- VALIDATE: `npx vitest run tests/check/product-version.tcs-144.test.ts tests/check/product-version.tcs-140.test.ts tests/check/appliance-versions.tcs-128.test.ts`
- SATISFIES: "the strip refuses when the cut part holds rc, alpha, beta, pre, dev, git, a<N> or b<N>; ~ is cut only for ~bpo, ~deb and ~ubuntu. a<N> and b<N> suffixes sort before the release"

### T5. dependency-match normalizes stored versions (item 5)
- src/queue/dependency-match.ts:176: for product deps, `version = normalizeProductVersion(d.version, comparator)?.version ?? d.version`. If the result is still invalid_version, deliver once as `may_affect: true`. Exactly-once holds: the delivery key stays `(watchlist_id, advisory_id)` (iron rule 4), so "once" is the existing dedup, not new state.
- VALIDATE: `npx vitest run tests/queue/dependency-match.tcs-144.test.ts`
- SATISFIES: "the dependency-match pass normalizes the stored version with the same function as the route; a version that still does not parse is delivered once as 'may affect you'"

### T6. CLI exit codes (item 6)
- packages/cli/src/stack.ts `check` (line ~298) and `watch` (~343): exit 1 if any affected; else 3 if any skip reason in {invalid_version, unknown_product, partial_coverage} or os unsent or unresolved; else 0, printing a "review by hand:" list for check_advisory (and invalid_range) skips. One shared helper `exitFor(affected, skipped, osUnsent)` in stack.ts.
- Docs: edit docs/API.md (the source the generator reads), then `npm run gen:docs` regenerates site/docs.generated.ts. Never hand-edit the generated file.
- VALIDATE: `npx vitest run tests/cli/stack-exit.tcs-144.test.ts && npm run gen:docs && git diff --exit-code site/docs.generated.ts` (after commit)
- SATISFIES: "the CLI exits 1 when an item is affected, 3 when an item could not be judged at all ..., and 0 with a printed 'review by hand' list when the only skips are check_advisory. Document it through the generator."

### T7. The import sets history_complete (item 7)
- src/routes/internal-import-product.ts: on a request with `final: true` and 0 errors in this request and no failed batch recorded on the backfill row, run one statement per enabled product: `UPDATE product_catalog SET history_complete = 1, coverage_since = ? WHERE enabled = 1 AND id IN (SELECT component FROM advisories WHERE source... ) AND EXISTS (cna alias with '|' or 'cpe:' )`. Concretely a set-based UPDATE using the existing `PRODUCT_HISTORY_DONE_SQL` writer semantics, moved to a set form in src/check/product.ts (the one writer). A product with 0 cvelist advisories stays 0.
- Failed batch tracking: a batch with errors writes `failed = 1` into the existing backfill row JSON/column if one exists; otherwise the script (scripts/backfill/cvelist-import.mjs) stops on an errors response and never posts `final`. Chosen: the script stops and the route also refuses to mark when the request itself has errors (see ASSUMPTIONS).
- VALIDATE: `npx vitest run tests/backfill/history-complete.tcs-144.test.ts`
- SATISFIES: "the history import sets history_complete = 1 for a product only when ... A product with 0 imported rows is never marked complete. The mark is made by the import route, with a test."

## Files to touch
- migrations/0049_cna_aliases.sql (new)
- scripts/report/cna-alias-coverage.mjs (new)
- src/ingest/cvelist.ts
- src/routes/internal-import-product.ts
- src/check/product.ts
- src/check/match/dotted.ts
- src/queue/dependency-match.ts
- packages/cli/src/stack.ts
- scripts/backfill/cvelist-import.mjs
- docs/API.md
- site/docs.generated.ts (generated by `npm run gen:docs`)
- tests/fixtures/cvelist/CVE-2023-38545.json, CVE-2023-2650.json, CVE-2024-3400.json, CVE-2023-20198.json, CVE-2025-24813.json (new, real records)
- tests/ingest/cvelist-aliases.tcs-144.test.ts (new)
- tests/ingest/cvelist-ranges.tcs-144.test.ts (new)
- tests/queue/dependency-match.tcs-144.test.ts (new)
- tests/check/product-version.tcs-144.test.ts (new)
- tests/backfill/history-complete.tcs-144.test.ts (new)
- tests/cli/stack-exit.tcs-144.test.ts (new)

## Tests that must change
- `tests/check/product-version.tcs-140.test.ts`: if it pins `~dev`/`~b1`/`-0.rc1` strips to the release, TCS-144 changes that premise (strip now refuses). Edit only those cases.
- Any existing CLI stack test pinning exit 3 on a check_advisory-only skip: TCS-144 changes that premise to exit 0. Build greps `tests/cli` for `stack` and lists the hit in TEST-CHANGE lines.

## Verify (run, not edited)
- npm run typecheck
- npm test
- tests/worker/migrations.tcs-1.test.ts (migration applies cleanly)

## Shared files
- docs/API.md: the generator source; one section edited in place (stack exit codes). No folder exists.
- site/docs.generated.ts: generated output, committed with its source.
- `tests/worker/migrations.tcs-1.test.ts`: this plan does not edit it. It only runs the existing test to prove the new migration file applies cleanly; the migration itself is a new file in `migrations.d/`.

## Tables looked at
- none: this plan adds no table. Rows go into product_aliases (existing). history_complete is an existing column.

## Changed symbols
- function `rangesOf`: rejects empty/inverted ranges (returns null).
- function `docsOf`: validates bounds with the product comparator; signature of `resolved` map value changes to `{id, comparator}`. Callers: src/ingest/cvelist.ts run loop, src/routes/internal-import-product.ts (both updated).
- function `resolve` (cvelist): also returns comparator.
- function `parseDotted`: accepts `M<N>`, `a<N>`, `b<N>` pre-release tags.
- function `normalizeProductVersion`: refuses pre-release cuts; tilde only for bpo/deb/ubuntu.
- function dependency-match pass (src/queue/dependency-match.ts): normalizes product versions; delivers invalid_range and invalid_version as may_affect.
- verb `tocsin stack check` / `tocsin stack watch`: new exit-code rule.
- route `POST /internal/import/product`: marks history_complete on final.

## Design collisions
- `tocsin stack check`: combine — PR #145 (09c88b16605b, TCS-139) never edits packages/cli/src/stack.ts; the match is text only, from the regenerated site/docs.generated.ts and the email-alert lines of docs/API.md. TCS-144 rebases on it, edits only the stack exit-code section of docs/API.md, and reruns `npm run gen:docs`, so the generated file holds both changes.

## Failure modes
n/a for bin/ and worker/ (no path under them changes). Kept short:
- Decision rule (empty range): cases [8.4.0,8.4.0) null; [3.1.0,3.1.0) null; [2.0,1.0) null; [1.0,2.0) kept; last_affected == introduced kept (single version). Test: cvelist-ranges.tcs-144.
- Decision rule (strip): refuse `-0.1.rc1.el9`, `-0.rc1.fc40`, `~dev-1`, `~b1`, `~git2024`; keep cutting `-1ubuntu1`, `~bpo12`, `~deb12u1`, `+deb12u2`, `-r0`. Test: product-version.tcs-144.
- Defaults in prod: no new knob.

## System invariants
- (a) Cross-run state: no new store. Delivery dedup stays the deliveries unique key `(watchlist_id, advisory_id)`; history mark is the product_catalog column, written by one writer.
- (b) Side effects: the may_affect delivery uses the existing enqueue path; nothing new is sent outside it. The history mark is written only after the final batch's upserts commit; a request with errors writes no mark.
- (c) Negatives that must NOT trigger: `1.1.1a` is not a pre-release; `9.3p1` stays post-release; `1.24.0-1ubuntu1` still strips; a valid [1.0,2.0) range is still a range; a product with 0 cvelist rows is never marked complete; an import with an error batch is never marked complete.
- (d) Neighbors: the cvelist cron (same `docsOf`) gets the same validation; site/data.ts reads history_complete (no change); /v1/check reads ranges through the same matcher.

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "CNA aliases for every enabled catalog product, as product_aliases rows" | T1 | migrations/0049_cna_aliases.sql | cvelist-aliases.tcs-144 |
| "a report script that lists, per catalog product, how many CVE List records resolve to it" | T1 | scripts/report/cna-alias-coverage.mjs | cvelist-aliases.tcs-144 (report fn on fixtures) |
| "introduced is not below its fixed ... falls back to check_advisory" | T2 | src/ingest/cvelist.ts | cvelist-ranges.tcs-144 |
| "a bound that does not parse makes the range check_advisory" + "13.x" | T3 | src/ingest/cvelist.ts | cvelist-ranges.tcs-144 |
| "delivers invalid_range as may affect you" + "Tomcat 9.0.90 ... 1 delivery" | T3 | src/queue/dependency-match.ts | dependency-match.tcs-144 |
| "Tomcat milestone versions get real ordering" | T3 | src/check/match/dotted.ts | product-version.tcs-144 |
| "the strip refuses when the cut part holds rc, alpha, beta, pre, dev, git, a<N> or b<N>" | T4 | src/check/product.ts | product-version.tcs-144 |
| "a<N> and b<N> suffixes sort before the release" | T4 | src/check/match/dotted.ts | product-version.tcs-144 |
| "normalizes the stored version with the same function as the route" | T5 | src/queue/dependency-match.ts | dependency-match.tcs-144 |
| "a version that still does not parse is delivered once" | T5 | src/queue/dependency-match.ts | dependency-match.tcs-144 |
| "CLI exits 1 ... 3 ... 0 with review by hand" | T6 | packages/cli/src/stack.ts | stack-exit.tcs-144 |
| "Document it through the generator" | T6 | docs/API.md | npm run gen:docs diff check |
| "history_complete = 1 only when ... finished without error, at least 1 record ..., alias report shows its CNA aliases" | T7 | src/routes/internal-import-product.ts | history-complete.tcs-144 |
| NEGATIVE "A product with 0 imported rows is never marked complete" | T7 | same | history-complete.tcs-144 |
| "After deploy: POST /v1/check for curl 8.3.0 does not return clean" | T1+T2 | — | post-deploy probe (manual, not on PR path) |

## Acceptance tests
- tests/ingest/cvelist-aliases.tcs-144.test.ts: migrated DB; real fixtures curl CVE-2023-38545, PAN-OS CVE-2024-3400, IOS XE CVE-2023-20198, Tomcat CVE-2025-24813 each resolve (via `resolve`+`docsOf`) to their catalog product id; every enabled product has >= 1 `vendor|product` or `cpe:` alias row.
- tests/ingest/cvelist-ranges.tcs-144.test.ts: curl 8.3.0 vs CVE-2023-38545 doc -> matchAdvisory is affected or skipped check_advisory, never `{affected:false}` without skip; OpenSSL 3.1.0 vs CVE-2023-2650 same; a synthetic `13.x` bound gives check_advisory; a valid range still yields its range.
- tests/queue/dependency-match.tcs-144.test.ts: Tomcat 9.0.90 watch row + CVE-2025-24813 advisory -> 1 delivery with may_affect; re-run -> still 1; stack row `1.24.0-1ubuntu1` matched as `1.24.0` (affected against nginx range).
- tests/check/product-version.tcs-144.test.ts: `2.4.0-0.1.rc1.el9`, `1.25.0~dev-1`, `3.12.0~b1` do not normalize to the release; `1.25.0b2 < 1.25.0`; `9.0.0.M1 < 9.0.0`; `1.1.1a` and `1.24.0-1ubuntu1` keep current behavior.
- tests/backfill/history-complete.tcs-144.test.ts: final import with 0 resolved records -> 0; final import with records -> 1 for that product only; a final request with an upsert error -> 0.
- tests/cli/stack-exit.tcs-144.test.ts: affected -> 1; invalid_version / unknown_product / partial_coverage / os unsent -> 3; only check_advisory -> 0 and stdout holds "review by hand".
Regression risk: tests/check/product-version.tcs-140, product-rangeless.tcs-140, appliance-versions.tcs-128, ingest/cvelist.tcs-124, backfill/import.tcs-32, cli stack tests, check/product-coverage.tcs-138.

## QA screens
- No UI change. API: POST /v1/check with `{ecosystem:"product",name:"curl",version:"8.3.0"}`; /docs page shows the new exit-code text.

## Reproduction
REPRO: write tests/ingest/cvelist-ranges.tcs-144.test.ts first; `npx vitest run tests/ingest/cvelist-ranges.tcs-144.test.ts` fails on 4b84282 (curl 8.3.0 returns {affected:false}).
OBSERVED: CVE-2023-38545 stored as [8.4.0, 8.4.0); curl 8.3.0 reads clean. Tomcat 9.0.90 gets invalid_range and no delivery.
EXPECTED: affected or check_advisory; a may_affect delivery for Tomcat.
ROOT CAUSE: src/ingest/cvelist.ts:187 (pushes `{introduced, fixed}` with no order check); src/queue/dependency-match.ts:183 (delivers only affected and check_advisory); src/ingest/cvelist.ts:249 (resolve finds no alias).
BLAST RADIUS: cvelist cron ingester and internal-import-product route (both call docsOf/resolve); /v1/check and the stack watch delivery pass (matchAdvisory consumers); normalizeProductVersion callers (resolveProducts in src/check/product.ts, dependency-match).

## ASSUMPTIONS
- "the alias report shows its CNA aliases" for the T7 gate: assumed to mean the product has >= 1 alias row of the form `vendor|product` or `cpe:...` in product_aliases (checked in SQL inside the route). Other reading: the route runs the full report; rejected because the report needs the whole CVE List.
- "its import finished without error": assumed the final request has 0 errors AND the import script stops on any batch with errors (so no `final` is posted after a failed batch). Other reading: persist a per-run failed flag; that needs a column, so not done.
- "at least 1 record resolved to it": assumed = >= 1 advisory row with source cvelist and component = product.
- invalid_range delivered as may_affect also in /v1/check output? Assumed no: /v1/check keeps reporting it as skipped; only the delivery pass and CLI change.
- Alias strings: taken from real CVE List records fetched during execute; a product whose CNA uses no record yet gets its best-known vendor|product string and shows in the report.
- Milestone `M<N>` ranks below alpha.

## Design collision check (BH-5791)

Checked 7 listed and 0 derived symbols against main 4b842828e85f..4b842828e85f and 2 open PRs.
- `tocsin stack check` (function, listed): PR #145 09c88b16605b, (text match). Resolution: combine.

## Size
KIND: bug
FILES: 10
LINES: 650
DIFF_KB: 260

SIZE: L
