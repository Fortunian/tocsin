# Plan: TCS-125 (TCS-123.2) Stack watch with webhook alerts

Blocker #124 is merged on main (00247ea, product namespace + `product_catalog`/`product_aliases` + `resolveProducts`). Already-on-main check: `git log origin/main -S max_stack_items` and `rg "/stack|v1/products"` found nothing. Nothing of this ticket is on main.

## Spec changes from comments
- IC_kwDOVS0v0s8AAAABzDUsvw (#issuecomment-7721004223), liorwn: adds shared rollout rules; no scope removed. Binding items: no new matcher (T2 reuses `resolveProducts` + `dependency-match.ts` unchanged); unresolved items never reported clean (T2 `unresolved[]`, T6 CLI exit 3); generated docs only via `gen:docs/gen:skills/gen:schema` (T7); webhook proof on private endpoint only (post-deploy check); free plan 500 stack items per list (T1).

## Scope
1. Migration `migrations/0041_stack_watch.sql`: `ALTER TABLE plans ADD COLUMN max_stack_items INTEGER; UPDATE plans SET max_stack_items=500 WHERE id='free' AND max_stack_items IS NULL;` `ALTER TABLE watchlist_dependencies ADD COLUMN source TEXT` (NULL = lockfile, 'stack'), settings row `products.search_page_cap`=100. No new table. Index on `advisories(ecosystem, name)` already exists (used by candidates); EXPLAIN test proves it.
2. `POST /v1/watchlists/:id/stack` in new file `src/routes/watchlists-stack.ts`, mounted from `src/routes/watchlists.ts` (one line). Body: JSON `{items:[{product,version}], os?:{release,packages[]}}` or YAML upload (`tocsin.stack.yml`, parsed by new `src/watchlists/stack.ts`, minimal YAML subset parser for this fixed shape, no new dependency). Items become `Dependency{ecosystem:'product'}`; `os` maps to the existing TCS-38 alpine/debian fields. `resolveProducts` splits resolved/unknown; unknown -> `unresolved[]`. Same transaction batch as `/lockfile` (delete set, chunked insert, list update with `dependencies_at=now`, `MATCH_REWIND_SQL`). Cap: `limits.max_stack_items` (NULL -> 500 fail-closed like lockfile), checked before write; atomic because the replace is one D1 batch (same as lockfile). Response: `{watchlist_id, items, unresolved, ...runCheck result}`.
3. `min_severity: high` default: when a list has `min_severity` NULL and no prior dependencies, the first stack upload sets it to `high` in the same batch.
4. `GET /v1/products?q=` new `src/routes/products.ts`: `product_aliases` alias prefix (`alias >= ? AND alias < ?||char(0x10FFFF)` uses alias PK), join enabled catalog, LIMIT page cap (settings row), ETag via `src/feed/etag.ts`. Public, no list rows to client beyond cap.
5. `src/middleware/auth.ts`: add `max_stack_items` to AUTH_SQL and limits.
6. CLI `packages/cli/src/stack.ts` + wire in `cli.ts`: `stack detect` (spawn each command, pure parse functions per command, write `tocsin.stack.yml`), `stack check` (POST /v1/check with product deps; exit 0/1/3 as `check`; unresolved>0 -> 3), `stack watch --webhook <url>` (create list then POST /stack).
7. MCP `workers/mcp/src/tools.ts`: tool `tocsin_stack_check` calling `/v1/check` with product items, returns affected + unresolved.
8. Docs via generators: `npm run gen:docs gen:skills gen:schema`; source edits only in `src/routes/discovery.ts` (llms text) and README source section.

## Files to touch
- migrations/0041_stack_watch.sql
- tests/worker/migrations.d/0041_stack_watch.txt
- src/routes/watchlists-stack.ts
- src/routes/watchlists.ts
- src/routes/products.ts
- src/app.ts
- src/watchlists/stack.ts
- src/middleware/auth.ts
- src/routes/discovery.ts
- packages/cli/src/stack.ts
- packages/cli/src/cli.ts
- workers/mcp/src/tools.ts
- README.md
- tests/watch/stack.tcs-125.test.ts
- tests/routes/watchlists-plan.tcs-125.test.ts
- tests/routes/products.tcs-125.test.ts
- packages/cli/test/stack.tcs-125.test.ts
- workers/mcp/test/stack-check.tcs-125.test.ts
- generated outputs of gen:docs / gen:skills / gen:schema (regenerated, never hand-edited)

## Sibling claims (not touched)
TCS-128 holds migrations/0040_vendor_appliances.sql, src/check/match/index.ts, src/ingest/upsert.ts and vendor ingesters. This plan uses migration 0041 and touches no matcher or ingest file. If 0040 is not merged when this lands, number stays 0041 (gap is allowed by apply order).

## Shared files
- src/routes/watchlists.ts: one mount line only; logic lives in new file.
- src/app.ts: one route line, sorted.
- README.md / discovery.ts: one section each; generated pages via generators.
- `tests/worker/migrations.tcs-1.test.ts`: not edited; the plan only runs it as a regression check, because the new migration is a new file in `tests/worker/migrations.d/`-style folders and the existing suite must stay unchanged.

## Tests that must change
None.

## Changed symbols
- route `POST /v1/watchlists/:id/stack`: new.
- route `GET /v1/products`: new.
- function `AUTH_SQL` / limits type in auth.ts: adds `max_stack_items`. callers: left alone: additive field.
- verb `tocsin stack detect|check|watch`: new.
- format `tocsin.stack.yml`: new (writer: CLI detect; readers: route, CLI check/watch).
- format MCP tool `tocsin_stack_check`: new.

## Tasks
T1 Migration + auth limit.
VALIDATE: npm run migrate:local && npx vitest run tests/watch/stack.tcs-125.test.ts -t "item 501"
SATISFIES: "`plans.max_stack_items` (free plan row: 500). The cap is enforced atomically"

T2 Stack route (JSON + YAML, unresolved, replace, rewind).
VALIDATE: npx vitest run tests/watch/stack.tcs-125.test.ts
SATISFIES: "`POST /v1/watchlists/:id/stack` ... returns the affected items now plus `unresolved[]`"

T3 Delivery via existing match pass + 30-day rule from upload time.
VALIDATE: npx vitest run tests/watch/stack.tcs-125.test.ts -t "delivery"
SATISFIES: "The dependency-match pass delivers for stack items ... 30-day age rule applies from the upload time"

T4 min_severity high default.
VALIDATE: npx vitest run tests/watch/stack.tcs-125.test.ts -t "min_severity"
SATISFIES: "A new stack list defaults to `min_severity: high`"

T5 Products search route.
VALIDATE: npx vitest run tests/routes/products.tcs-125.test.ts tests/routes/watchlists-plan.tcs-125.test.ts
SATISFIES: "`GET /v1/products?q=`: catalog search by alias prefix, page cap 100, ETag"

T6 CLI stack commands.
VALIDATE: npx vitest run packages/cli/test/stack.tcs-125.test.ts
SATISFIES: "CLI (`packages/cli`): `tocsin stack detect` ... `stack check` ... `stack watch --webhook <url>`"

T7 MCP tool + generated docs.
VALIDATE: npx vitest run workers/mcp/test/stack-check.tcs-125.test.ts && npm run gen:docs && npm run gen:skills && npm run gen:schema && git diff --exit-code after second run
SATISFIES: "MCP: tool `tocsin_stack_check` ... Skills, plugin skill, `llms.txt`, README and API docs through the generators"

## Iron laws that bite
- Additive-only schema (ALTER ADD COLUMN only); no new table, so no new retention rule; `watchlist_dependencies` keeps its existing retention (cascade on list delete).
- Knobs: 500 = plan row; page cap 100 = settings row `products.search_page_cap`, code fallback names it.
- Indexes: stack match reads `advisories (ecosystem, name)` (existing); products search uses `product_aliases` PK. EXPLAIN tests for both.
- No metered call, no LLM in request path. No UI screens (API/CLI only) -> sortable headers/cards n/a.
- Scalable tests: CLI detect tests use fixture strings, no real spawn; MCP test uses fake fetch; webhook delivery tests use the existing signed-delivery test seam.
- Build discipline: one heavy check at a time; no hand-edit of generated files.

## Performance
Route reads: ownership + plan (auth already loaded), `resolveProducts` (1 statement) and `runCheck` + settings read in parallel (Promise.all), then one batch. ~4 statements + chunked inserts. 12-month rows: watchlist_dependencies under 1M (500 per list cap); product_aliases under 1k; advisories ~400k. Products response bounded by cap (<20 KB).

## ASSUMPTIONS
- "new stack list" = a list with no prior dependencies getting its first stack upload; set min_severity=high only if NULL. Other reading: a separate list-create flag; not done.
- Stack items stored with `source='stack'` column on existing table rather than a new table; a stack upload replaces the whole dependency set (lockfile and stack share one set), as "replaces the set" says.
- YAML: minimal parser for the fixed `items`/`os` shape; other YAML features return 400.
- `stack check` uses stateless `/v1/check`, not a list.
- `os.packages` limited to Debian/Alpine (out of scope otherwise); rpm output parsed by detect but sent as unresolved if release not debian/alpine.

## System invariants
(a) Cross-run state: `watchlist_dependencies` (existing, keyed list+ecosystem+name) and existing match-lane cursor; deliveries dedup on existing (watchlist_id, advisory_id) unique key, so a second pass makes no row.
(b) Side effects: webhook delivery is the existing deliveries queue (row written before send, status updated after); unchanged.
(c) Negative list: unknown product -> unresolved, never clean; disabled catalog product -> unresolved; version string with no range -> "may affect" per existing path; advisory older than upload-30d -> no delivery; lockfile-only list unaffected by products route.
(d) Neighbors: dependency-match cron lane (rewind only, shape unchanged); TCS-128 appliance matcher (no file overlap); `max_watch_dependencies` cap not applied to stack route (separate cap).

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "POST /v1/watchlists/:id/stack ... JSON or a tocsin.stack.yml upload" | T2 | src/routes/watchlists-stack.ts, src/watchlists/stack.ts | tests/watch/stack.tcs-125.test.ts |
| "the upload replaces the set and rewinds the match lane" | T2 | watchlists-stack.ts | stack.tcs-125 "replace" |
| "returns the affected items now plus unresolved[]" | T2 | watchlists-stack.ts | stack.tcs-125 "unresolved" |
| "plans.max_stack_items (free plan row: 500) ... atomically" | T1 | 0041_stack_watch.sql, auth.ts | stack.tcs-125 "item 501" |
| "GET /v1/products?q= ... page cap 100, ETag" | T5 | src/routes/products.ts | tests/routes/products.tcs-125.test.ts |
| "dependency-match pass delivers ... 30-day age rule from upload time" | T3 | (no change, dependencies_at set) | stack.tcs-125 "delivery", "old advisory" |
| "A new stack list defaults to min_severity: high" | T4 | watchlists-stack.ts | stack.tcs-125 "min_severity" |
| "tocsin stack detect / check / watch" | T6 | packages/cli/src/stack.ts | packages/cli/test/stack.tcs-125.test.ts |
| "MCP: tool tocsin_stack_check" | T7 | workers/mcp/src/tools.ts | workers/mcp/test/stack-check.tcs-125.test.ts |
| "Skills, plugin skill, llms.txt, README and API docs through the generators" | T7 | discovery.ts, README.md | generator idempotence check |
| "EXPLAIN QUERY PLAN ... names the (ecosystem, name) index" | T5 | - | tests/routes/watchlists-plan.tcs-125.test.ts |
| Negative: "never reported as clean" (comment) | T2/T6 | stack.ts, cli | unresolved -> exit 3 test |

## Acceptance tests
- tests/watch/stack.tcs-125.test.ts: JSON and YAML upload store items, unknown product in `unresolved[]`; new advisory for stored product -> one delivery row with `affected_json`; second pass -> none; advisory older than upload-30d skipped; item 501 on free -> 413, set unchanged; first upload sets min_severity high.
- tests/routes/watchlists-plan.tcs-125.test.ts: EXPLAIN QUERY PLAN of stack match read names the `(ecosystem, name)` index.
- tests/routes/products.tcs-125.test.ts: prefix `ng` returns f5:nginx; cap respected; ETag 304 on If-None-Match; disabled product absent.
- packages/cli/test/stack.tcs-125.test.ts: each detect parser on fixture output; check exits 0/1/3; unresolved -> 3.
- workers/mcp/test/stack-check.tcs-125.test.ts: tool output equals route affected items (fake fetch).
- After deploy (manual): test list with stack gets one signed webhook for a seeded advisory on a private endpoint.
Regression risk: tests/watch/*tcs-37*, tests/routes/watchlists-limits.tcs-8, check-plan.tcs-124, discovery tests, migrations.tcs-1.

## Verify (run, not edited)
- npm run typecheck; npm test (one at a time)
- tests/worker/migrations.tcs-1.test.ts

## QA screens
No UI. API: POST /v1/watchlists/:id/stack, GET /v1/products?q=nginx; CLI `tocsin stack detect`.

## Design collision check (BH-5791)

Checked 6 listed and 0 derived symbols against main 00247ea74221..00247ea74221 and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 11
LINES: 650
DIFF_KB: 70

KIND: feature
SIZE: L
