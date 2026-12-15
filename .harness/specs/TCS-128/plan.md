# TCS-128 plan: network appliances (Fortinet, Cisco, Palo Alto) — rollout wave 5 of 6

Re-plan r3. Build 202612151012 ended REVIEW_BLOCKED (pr-self-check test-ownership); build 202612151120 (r2) passed review (APPROVE, tier 2) but ended BUILD_DEFERRED: push of ticket/tcs-128-r2 rejected. origin/main is still 696c80d, so the r2 plan stands unchanged; this build pushes to ticket/tcs-128-r3 and the PR body carries every TEST-CHANGE line below. Base is now 696c80d (TCS-125 and TCS-126 merged; 0041 is used, so this ticket's migration is 0042).
Blocked-by #124 is closed: merged on main as 00247ea (product namespace, `product_catalog`, `product_aliases`, `dotted` comparator, seams `src/ingest/vendor-{fortinet,cisco,paloalto}.ts`).
ALREADY ON MAIN? Checked `git log origin/main --since=2026-12-15T02:20:38Z -- src/ingest/vendor-*.ts src/check/match/`: only the TCS-124 empty seams. Nothing of this ticket is done.
CodeGraph: NOT AVAILABLE on this box; callers below come from grep.

## Live feeds (probed this session, 2026-12-15 ~10:20Z)
All three vendors publish CSAF 2.0 JSON. One shared CSAF reader serves all three (the body allows sharing when both publish CSAF; Palo Alto does too).
- Fortinet: RSS `https://filestore.fortinet.com/fortiguard/rss/ir.xml` (200 text/xml). Each `<item>` carries `<csaf:link>` to `https://filestore.fortinet.com/fortiguard/psirt/csaf_<slug>_fg-ir-NN-NNN.json`.
- Cisco: `https://www.cisco.com/.well-known/csaf/provider-metadata.json` (200) and `https://www.cisco.com/.well-known/csaf/changes.csv` (200, lines `2026/cisco-sa-<id>.json,<ISO time>`, newest first). Public, no credential. Not the openVuln API (out of scope).
- Palo Alto: list `https://security.paloaltonetworks.com/json/` (200 JSON array of `{ID, product[], ...}`) and per advisory `https://security.paloaltonetworks.com/csaf/<ID>` (200, `document.category = csaf_vex`, `product_tree` branches vendor > product_name > product_version).
T1 saves one real document per vendor under `tests/fixtures/<source>/` with a README naming URL and fetch time. If a fetch is refused in the build session, use the documents fetched here (same rule TCS-124 used) and say so in the PR body.

## Scope
1. Shared CSAF reader `src/ingest/csaf.ts`: parse a CSAF 2.0 document (`document.tracking.id`, `vulnerabilities[].cve`, `product_status.known_affected/fixed`, `product_tree` branches incl. `product_version` and `product_version_range` with `vers:` strings or `<`/`>=` text), resolve product names through `product_aliases`, return one `AdvisoryInput` per (CVE, catalog product) with `source_id = <CVE>|<vendor:product>`, `ecosystem='product'`, `component=<vendor:product>`, ranges in OSV shape. Unparseable versions keep the row with no range plus a warning ("may affect you, check the advisory"). An unknown document format throws `CsafFormatError` -> warning, 0 writes.
2. Three ingesters `vendor-fortinet`, `vendor-cisco`, `vendor-paloalto` (fill the seam files), each: read delta index (RSS / changes.csv / json list) after the stored cursor, ledger row per document id, fetch only `pending`/due rows, write via `upsertAdvisory` under `withD1Retry`, stop at `max_writes_per_tick`. Registered in `defaultRegistry` and `LEDGER_TABLES`.
3. Migration `migrations/0042_vendor_appliances.sql`: 3 ledger tables, catalog rows, aliases, sources rows (config_json knobs), indexes.
4. Comparators `fortios`, `iosxe`, `panos` in `src/check/match/appliance.ts`.
5. Merge priority: a vendor row of the same CVE + `ecosystem` + `component` as a `cvelist` row merges into it, and the vendor's `affected[]` and `fixed_versions` replace cvelist's.

## Files to touch
- `src/ingest/csaf.ts` (new)
- `src/ingest/vendor-fortinet.ts` (seam, fill)
- `src/ingest/vendor-cisco.ts` (seam, fill)
- `src/ingest/vendor-paloalto.ts` (seam, fill)
- `src/ingest/registry.ts` (3 entries)
- `src/ingest/ledgers.ts` (3 entries)
- `src/ingest/upsert.ts` (vendor-priority for affected/fixed_versions in `merge`)
- `src/check/match/appliance.ts` (new)
- `src/check/match/index.ts` (COMPARATORS + COMPARATOR_ONLY: fortios, iosxe, panos)
- `migrations/0042_vendor_appliances.sql` (new)
- `tests/worker/migrations.d/0042_vendor_appliances.txt` (new, empty)
- `tests/worker/sources.d/vendor-fortinet.json`, `vendor-cisco.json`, `vendor-paloalto.json` (new; seeded config_json)
- `docs/api/sources/vendor-fortinet.md`, `vendor-cisco.md`, `vendor-paloalto.md` (replace "Not built yet")
- `docs/RETENTION.md` (3 ledger sections; one line each in sorted place — shared file, see below)
- generated outputs from `npm run gen:docs` / `gen:skills` / `gen:schema` (docs/API.md, site/docs.generated.ts, skills) — regenerated, never hand-edited
- `tests/fixtures/vendor-fortinet/*`, `tests/fixtures/vendor-cisco/*`, `tests/fixtures/vendor-paloalto/*` (new)
- `tests/check/appliance-versions.tcs-128.test.ts` (new)
- `tests/ingest/vendor-fortinet.tcs-128.test.ts`, `tests/ingest/vendor-cisco.tcs-128.test.ts`, `tests/ingest/vendor-paloalto.tcs-128.test.ts` (new)
- `tests/ingest/csaf.tcs-128.test.ts` (new; merge priority + unknown format)
- `tests/routes/ledger-plan.tcs-128.test.ts` (new; EXPLAIN QUERY PLAN)
- `tests/check/appliance-check.tcs-128.test.ts` (new; POST /v1/check product FortiOS end to end with seeded KEV)
- `tests/check/product.tcs-124.test.ts`, `tests/cron/run.tcs-2.test.ts`, `tests/routes/site-freshness.tcs-35.test.ts`, `tests/routes/site-plan.tcs-10.test.ts`, `tests/routes/site.tcs-10.test.ts`, `tests/routes/status-ledger.tcs-50.test.ts` (count/list literals only; see Tests that must change)

## Shared files
- `docs/RETENTION.md`: no folder exists yet; add one section per table in sorted place (rule 5 of BH-10004). Conflict-hotspot #5.
- `src/ingest/registry.ts`, `src/ingest/ledgers.ts`, `src/check/match/index.ts`: maps, one line per entry in place; the map shape needs one file.
- `tests/worker/migrations.tcs-1.test.ts`: named for verify only; it globs `migrations.d/` and `sources.d/`, so new files carry the change. An edit, if any, is one comment line in its pinned sources list, which has no per-file folder.

## Sibling claims (not touched)
`/root/harness/state/claims/tocsin/` is empty at plan time. TCS-125 and TCS-127 are building other waves; they may also add migration 0040. If a sibling lands 0040 first, rename to the next free number at rebase (number gap is a [NOTE]).

## Tests that must change
This ticket adds 3 sources to the default registry (11 -> 14) and 7 catalog rows of family `appliance`. These existing tests pin the old counts. The r1 build changed them without TEST-CHANGE lines and pr-self-check refused it. Each one is listed here and must be copied to the PR body as a TEST-CHANGE line.
- `tests/check/product.tcs-124.test.ts`: the catalog query pins the TCS-124 product set; TCS-128 adds `appliance` family rows, so the query excludes `family = 'appliance'` (assertions for the 20 TCS-124 products unchanged).
- `tests/cron/run.tcs-2.test.ts`: case 3b pins the default registry key list; TCS-128 adds `vendor-cisco`, `vendor-fortinet`, `vendor-paloalto`.
- `tests/routes/site-freshness.tcs-35.test.ts`: pins "11 of 11 sources ok"; the source count becomes 14.
- `tests/routes/site-plan.tcs-10.test.ts`: pins the SOURCES list of 11; it becomes 14.
- `tests/routes/site.tcs-10.test.ts`: pins the 11-source count; it becomes 14.
- `tests/routes/status-ledger.tcs-50.test.ts`: pins the ledger/source count; 3 vendor ledgers are added.
- `tests/worker/migrations.tcs-1.test.ts`: no edit expected (it globs `migrations.d/` and `sources.d/`).
Rule: change only the count or list literal, never weaken an assertion.

## Spec changes from comments
- 7732585037 board-harness-board: harness status (build blocked on test-ownership); no scope change. This plan adds the TEST-CHANGE lines.
- 7721005397 liorwn: adds rollout design rules: catalog-driven writes (T3 resolves via enabled `product_catalog` only), `source_id=<CVE>|<vendor:product>` (T2), unresolved never clean (T2/T5), D1 load rules (bounded batches via `withD1Retry`, delta read, `max_writes_per_tick` knob — T3), generators only (T7), live feed fetched first with fixture (T1), no proof writes to a client-visible surface (T8).

## Tasks

T1. Fetch each live feed once; save one real CSAF document plus one delta index per vendor under `tests/fixtures/vendor-<v>/` with README (URL, time, format). Pick a Fortinet FortiOS advisory, a Cisco IOS XE or ASA advisory, a PAN-OS advisory with `-h` hotfix fixed versions.
VALIDATE: `ls tests/fixtures/vendor-fortinet tests/fixtures/vendor-cisco tests/fixtures/vendor-paloalto` shows a `.json` document, an index file and README.md each.
SATISFIES: comment 7721005397 "Each wave starts by fetching its live upstream feed once and recording the real URL, format and one real fixture".

T2. Add `src/check/match/appliance.ts` with `fortiosComparator` (dotted numeric, `7.4.3 < 7.4.10`), `iosxeComparator` (numeric parts then optional lowercase letter suffix, bare < lettered: `17.9.4 < 17.9.4a < 17.9.5`), `panosComparator` (numeric parts then optional `-hN`, bare < `-h1`: `11.1.2-h3 < 11.1.2-h4 < 11.1.3`). Each rejects anything else (`valid` false -> `invalid_version`). Register in COMPARATORS and COMPARATOR_ONLY in `src/check/match/index.ts`.
VALIDATE: `npx vitest run tests/check/appliance-versions.tcs-128.test.ts`
SATISFIES: "Comparators: `fortios`, `iosxe` (letter suffix, `17.9.4a`), `panos` (hotfix suffix, `11.1.2-h3`)".

T3. Add `src/ingest/csaf.ts` (shared reader) and fill the 3 seam ingesters. Reader: CSAF → per (CVE, resolved catalog product) `AdvisoryInput`; resolve via `PRODUCT_ALIAS_SQL`-style read on lowercased product names (one `IN json_each` read per document batch); product with no enabled catalog alias → skipped (no write). Range rules: `vers:` / `<X` / `>=A <B` / explicit version lists → OSV `introduced/fixed`/`last_affected`; fixed list from `product_status.fixed` names. Unparseable → row with `affected:[]` free-text + warning. Ingester loop: read index → upsert ledger rows `pending` for ids newer than cursor (bounded) → for up to `max_docs_per_tick` due rows fetch doc, parse, upsert advisories (stop at `max_writes_per_tick`), set ledger `ok` (writes>0 or unchanged) / `empty` (parsed, no catalog product) / `failed` with `next_check_at` backoff (`retry_after_s`, `max_attempts` knobs; terminal = `next_check_at NULL`). A doc with unknown format → `failed` terminal + warning, 0 advisory writes. Second run on same fixture → `unchanged`, 0 writes.
VALIDATE: `npx vitest run tests/ingest/vendor-fortinet.tcs-128.test.ts tests/ingest/vendor-cisco.tcs-128.test.ts tests/ingest/vendor-paloalto.tcs-128.test.ts tests/ingest/csaf.tcs-128.test.ts`
SATISFIES: "Three sources ... Fortinet and Cisco share one CSAF reader if both publish CSAF ... writes a warning when a document does not parse".

T4. Migration `0042_vendor_appliances.sql` (additive only): tables `vendor_fortinet_docs`, `vendor_cisco_docs`, `vendor_paloalto_docs` (`doc_id TEXT PRIMARY KEY, url TEXT NOT NULL, updated_at TEXT, state TEXT NOT NULL CHECK (state IN ('ok','empty','pending','failed')), attempts INTEGER NOT NULL DEFAULT 0, next_check_at TEXT, last_error TEXT, checked_at TEXT`), each `CREATE INDEX idx_<t>_state_next ON <t>(state, next_check_at)`; header names the query each index serves, row counts (Cisco ~3,000 docs history, Fortinet ~2,500, Palo Alto ~1,000; under 10,000 each in 12 months) and the retention rule. Catalog rows (`family='appliance'`): `fortinet:fortios` (fortios), `fortinet:fortimanager` (fortios), `fortinet:fortiproxy` (fortios), `cisco:ios_xe` (iosxe), `cisco:adaptive_security_appliance_software` (iosxe; ASA uses `9.18.4` / `9.16.3.23`, dotted parts are within that grammar), `paloaltonetworks:pan-os` (panos), `paloaltonetworks:globalprotect` (panos). Aliases: id, display name lowercased, CSAF product names lowercased ("fortios", "fortinet fortios", "ios xe", "cisco ios xe software", "asa", "cisco adaptive security appliance (asa) software", "pan-os", "palo alto networks pan-os", "globalprotect", ...) taken from the T1 fixtures. Sources rows `vendor-fortinet|cisco|paloalto` with config_json `{index_url, doc_url_base?, cursor, max_docs_per_tick:20, max_writes_per_tick:200, retry_after_s:21600, max_attempts:5, d1_retry_attempts, d1_retry_base_ms}`. Add `LEDGER_TABLES` entries and `defaultRegistry` entries.
VALIDATE: `npx vitest run tests/worker/migrations.tcs-1.test.ts tests/routes/ledger-plan.tcs-128.test.ts`
SATISFIES: "Each source has a ledger table registered in `src/ingest/ledgers.ts` (state `ok|empty|pending|failed`, index on `(state, next_check_at)`, retention rule)" and "Catalog rows with aliases: FortiOS, FortiManager, FortiProxy, IOS XE, ASA, PAN-OS, GlobalProtect".

T5. Merge priority in `src/ingest/upsert.ts` `merge()`: when the incoming key's source starts with `vendor-` and the stored doc was created by another source, take `affected` and `fixed_versions` from the incoming doc; when the stored creator is `vendor-*` and incoming is `cvelist`, keep stored `affected`/`fixed_versions`. Existing find-by-CVE match (`cve_primary`, `ecosystem`, `component`) already joins the rows; no SQL change.
VALIDATE: `npx vitest run tests/ingest/csaf.tcs-128.test.ts tests/ingest/upsert.tcs-2.test.ts tests/ingest/upsert-component-merge.tcs-41.test.ts`
SATISFIES: "Vendor advisories merge with the `cvelist` row of the same CVE and product ... with the vendor's fixed versions taking priority".

T6. EXPLAIN QUERY PLAN proof: seed 10,000 rows per ledger and 130,000 advisories; assert the due read (`WHERE state='pending' OR (state='failed' AND next_check_at <= ?) ORDER BY next_check_at LIMIT ?` written as two indexed reads), the status grouped read (`ledgerSql`) and the alias resolve use `idx_*_state_next` / PK, no `SCAN` of the table.
VALIDATE: `npx vitest run tests/routes/ledger-plan.tcs-128.test.ts`
SATISFIES: "`EXPLAIN QUERY PLAN` proof for each ledger query".

T7. Surfaces: rewrite `docs/api/sources/vendor-*.md` (URL, format, cadence, knobs, ledger), add the 3 RETENTION sections, run `npm run gen:docs && npm run gen:skills && npm run gen:schema`; commit generated output.
VALIDATE: `npm run gen:docs && git diff --exit-code docs/API.md site/docs.generated.ts` after commit (generator is idempotent), and `grep -c "Not built yet" docs/api/sources/vendor-*.md` returns 0 for all.
SATISFIES: comment 7721005397 "Each wave updates its own user-facing surfaces through the generators".

T8. End-to-end check test plus post-deploy probe. Test: seed FortiOS advisory from the Fortinet fixture plus a KEV row for its CVE, run kev pass, `POST /v1/check` `{ecosystem:"product", name:"FortiOS", version:<affected>}` returns it with `exploited:true` and `fixed_in`; `version:"7.4.x"` → `skipped invalid_version`; `name:"FortiWeb"` → `unknown_product`. After deploy (not in this session unless deployed): `curl -s -X POST https://tocsin.sh/v1/check -d '{"dependencies":[{"ecosystem":"product","name":"FortiOS","version":"<KEV version>"}]}'` read-only, no client surface written.
VALIDATE: `npx vitest run tests/check/appliance-check.tcs-128.test.ts`; post-deploy curl shows `"exploited":true`.
SATISFIES: "After deploy: `POST https://tocsin.sh/v1/check` for FortiOS at a version named in a KEV-listed advisory returns it with `exploited: true`".

T9. Final checks: `npm run typecheck` then `npm test` (one at a time, foreground). `test:perf` if present.
VALIDATE: both exit 0.
SATISFIES: repo Verification contract.

### T9: update count and list literals in other tickets' tests
Change only the literals listed under '## Tests that must change'. Copy each TEST-CHANGE line into the PR body.
VALIDATE: npx vitest run tests/check/product.tcs-124.test.ts tests/cron/run.tcs-2.test.ts tests/routes/site-freshness.tcs-35.test.ts tests/routes/site-plan.tcs-10.test.ts tests/routes/site.tcs-10.test.ts tests/routes/status-ledger.tcs-50.test.ts && bin pr-self-check reports no test-ownership finding
SATISFIES: "Each source has a ledger table registered in `src/ingest/ledgers.ts`" (registry and ledger additions keep existing suites green)

## Verify (run, not edited)
- `npx vitest run tests/worker/migrations.tcs-1.test.ts` — regression risk (comparator set, registry, ledger map, merge).
- `npx vitest run tests/check/product.tcs-124.test.ts` — regression risk (comparator set, registry, ledger map, merge).
- `npx vitest run tests/ingest/cvelist.tcs-124.test.ts` — regression risk (comparator set, registry, ledger map, merge).
- `npx vitest run tests/routes/check-plan.tcs-124.test.ts` — regression risk (comparator set, registry, ledger map, merge).
- `npx vitest run tests/watch/known-ecosystems.tcs-124.test.ts` — regression risk (comparator set, registry, ledger map, merge).
- `npx vitest run tests/routes/status-ledger.tcs-50.test.ts` — regression risk (comparator set, registry, ledger map, merge).
- `npx vitest run tests/ingest/registry.tcs-113.test.ts` — regression risk (comparator set, registry, ledger map, merge).
- `npx vitest run tests/ingest/upsert.tcs-2.test.ts` — regression risk (merge).
- `npx vitest run tests/ingest/upsert-component-merge.tcs-41.test.ts` — regression risk (merge).
- `npx vitest run tests/ingest/upsert-severity.tcs-7.test.ts` — regression risk (merge).

## Changed symbols
- function `merge` (src/ingest/upsert.ts): vendor sources take priority for `affected`/`fixed_versions`. callers: `upsertAdvisory` only.
- function `comparatorEcosystems` / const `COMPARATORS`, `COMPARATOR_ONLY`: 3 comparator names added (not ecosystems).
- const `defaultRegistry`, `LEDGER_TABLES`: 3 entries.
- format `sources.config_json` of rows vendor-*: new knob set.
- format CSAF reader output (`src/ingest/csaf.ts`): new.

## Edge cases
- PAN-OS advisory lists several hotfix trains per minor (`< 11.1.4-h41, < 11.1.6-h43`): each becomes its own `introduced`/`fixed` range bounded by the train (`introduced 11.1.4`, `fixed 11.1.4-h41`; next `introduced 11.1.5`...). Text that does not map → no range + warning.
- Cisco ASA 4-part versions, IOS XE letter suffix both in `iosxe` grammar; Cisco CSAF often lists explicit affected versions, not ranges → `versions[]` list, fixed from `product_status.fixed`.
- CSAF `vex` docs with `known_not_affected` only → `empty` ledger state, no write.
- A CVE-less CSAF vulnerability → `source_id = <tracking.id>|<vendor:product>`, `cve_ids` empty.
- Re-published doc (index time newer) → ledger row back to `pending`; upsert idempotent.
- Fetch 404 for a doc → `failed` with backoff; after `max_attempts` terminal.

## Iron laws applied
- Additive migration; D1/SQLite (no RLS — not Supabase). Indexes in same migration with EXPLAIN test. No correlated per-row subquery.
- Retention: ledger rows are one per vendor document (bounded by vendor output, < 10k each); rule in RETENTION.md: keep while the advisory exists, no delete job (same as `python_runtime_records`). Advisories history is never deleted.
- Knobs: every cap/backoff in `sources.config_json` with code fallback naming the row.
- Dedup-before-spend: feeds are free public HTTP, not metered; the ledger still prevents re-fetching `ok` docs.
- No LLM, no model id, De-AI n/a (published text is vendor title + link).
- UI: none. Sortable tables/drill-down n/a.
- Scalable tests: vendor feeds are fetched through an injected `fetch` (ingester ctx), tests use fixtures, 0 network calls.

## Performance
Ingest tick per source: 1 index fetch, 1 bounded ledger upsert batch, 2 indexed due reads, up to `max_docs_per_tick` doc fetches (sequential, bounded), 1 alias read per doc, ≤ `max_writes_per_tick` upserts in `withD1Retry` batches. Reads use PK and `idx_*_state_next`. Check request: unchanged statement count (alias read + candidate read).

## Failure modes
n/a — this plan changes no path under bin/ or worker/ (src/ingest is the worker code of the app repo, not the harness `worker/`). Failure handling is in T3: fetch error → ledger `failed`+backoff; format error → warning, 0 writes; D1 overload → `withD1Retry` and registry rerun.

## ASSUMPTIONS
- Ambiguous: "Fortinet and Cisco share one CSAF reader if both publish CSAF". Assumed: Palo Alto also uses it, because its feed is CSAF too. Other reading: separate PAN JSON parser.
- Ambiguous: Fortinet "FortiGuard PSIRT advisories" feed. Assumed: RSS `ir.xml` index plus the CSAF links in it. Other: scrape psirt HTML (rejected, unstable).
- Ambiguous: ASA comparator. Assumed: `iosxe` grammar (dotted parts + optional letter) covers ASA `9.16.3.23`. Other: a separate `asa` comparator.
- Ambiguous: catalog ids. Assumed CPE names `fortinet:fortios`, `fortinet:fortimanager`, `fortinet:fortiproxy`, `cisco:ios_xe`, `cisco:adaptive_security_appliance_software`, `paloaltonetworks:pan-os`, `paloaltonetworks:globalprotect` so they meet cvelist/NVD rows. Other: shorter ids, which would not merge with cvelist.
- Ambiguous: "vendor's fixed versions taking priority". Assumed: vendor replaces both `affected[]` and `fixed_versions` (they must agree). Other: replace only `fixed_versions`.
- History backfill: not in this wave; cursor starts at the migration date. A backfill goes through the Actions import route later.

## System invariants
(a) Cross-run state: per-source ledger tables keyed `doc_id` PK (natural unique key); cursor in `sources.config_json.cursor` is an operator-visible knob, advanced only after ledger rows are written.
(b) Side effects: only D1 writes. Ledger `ok` is set only after `upsertAdvisory` returns for every row of the doc in the same `withD1Retry` batch; a cap stop leaves the doc `pending`. No email/webhook sent by this code; the existing dependency-match pass handles alerts with the 30-day event age rule.
(c) Negative list for product resolution (must NOT write): "FortiWeb", "FortiGate-VM" model names not in catalog, "Cisco IOS" (not XE), "Prisma Access", "Cloud NGFW", "PAN-OS" with `known_not_affected` only. Tests include FortiWeb and Prisma Access/Cloud NGFW from the real PAN fixture.
(d) Neighbors: cron ingest registry (runs sequentially; per-tick caps bound D1 load), KEV pass (flags by `cve_primary`, no change), dependency-match pass (keys `(ecosystem,name)`, unchanged), cvelist ingester (merges via T5; order-independent both ways, tested), `/v1/status` ledger counts (reads `LEDGER_TABLES`).

## Requirements coverage
| Ticket words | Task | File | Test |
|---|---|---|---|
| "`vendor-fortinet` (FortiGuard PSIRT advisories)" | T3,T4 | src/ingest/vendor-fortinet.ts | tests/ingest/vendor-fortinet.tcs-128.test.ts |
| "`vendor-cisco` (... public CSAF data that needs no credential)" | T3,T4 | src/ingest/vendor-cisco.ts | tests/ingest/vendor-cisco.tcs-128.test.ts |
| "`vendor-paloalto` (Palo Alto Networks security advisories)" | T3,T4 | src/ingest/vendor-paloalto.ts | tests/ingest/vendor-paloalto.tcs-128.test.ts |
| "share one CSAF reader" | T3 | src/ingest/csaf.ts | tests/ingest/csaf.tcs-128.test.ts |
| "ledger table registered in `src/ingest/ledgers.ts` (state `ok|empty|pending|failed`, index on `(state, next_check_at)`, retention rule)" | T4,T7 | migrations/0042_vendor_appliances.sql, src/ingest/ledgers.ts, docs/RETENTION.md | tests/routes/ledger-plan.tcs-128.test.ts |
| "writes a warning when a document does not parse" | T3 | src/ingest/csaf.ts | vendor-*.tcs-128 "unknown format" case |
| "Catalog rows with aliases: FortiOS, FortiManager, FortiProxy, IOS XE, ASA, PAN-OS, GlobalProtect" | T4 | migrations/0042_vendor_appliances.sql | tests/check/appliance-check.tcs-128.test.ts (alias resolve for all 7) |
| "`panos` ... `11.1.2-h3 < 11.1.2-h4 < 11.1.3`" | T2 | src/check/match/appliance.ts | tests/check/appliance-versions.tcs-128.test.ts |
| "`iosxe` ... `17.9.4 < 17.9.4a < 17.9.5`" | T2 | src/check/match/appliance.ts | tests/check/appliance-versions.tcs-128.test.ts |
| "`fortios` `7.4.3 < 7.4.10`" | T2 | src/check/match/appliance.ts | tests/check/appliance-versions.tcs-128.test.ts |
| "an unparseable version is `invalid_version`, not clean" | T2 | src/check/match/index.ts | tests/check/appliance-versions.tcs-128.test.ts, appliance-check |
| "one real advisory fixture per vendor parses to the vendor's stated affected and fixed versions" | T1,T3 | tests/fixtures/vendor-*/ | vendor-*.tcs-128 |
| "a second run makes 0 writes" | T3 | src/ingest/csaf.ts | vendor-*.tcs-128 (D1 spy) |
| "unknown document format records a warning and writes nothing" | T3 | src/ingest/csaf.ts | vendor-*.tcs-128 |
| "merge with the `cvelist` row of the same CVE and product ... vendor's fixed versions taking priority" | T5 | src/ingest/upsert.ts | tests/ingest/csaf.tcs-128.test.ts (both orders) |
| "`EXPLAIN QUERY PLAN` proof for each ledger query" | T6 | — | tests/routes/ledger-plan.tcs-128.test.ts |
| "FortiOS at a version named in a KEV-listed advisory returns it with `exploited: true`" | T8 | — | tests/check/appliance-check.tcs-128.test.ts + post-deploy curl |
| Negative: "Out of scope: Ivanti, SonicWall, Citrix, Juniper, F5 BIG-IP, cloud services, the Cisco openVuln API" | T4 | migration adds no such catalog rows; Cisco reads changes.csv only | appliance-check asserts "Prisma Access"/"Cloud NGFW" → unknown_product |
| Negative (comment): "never reported as clean" / "never dropped" | T3 | src/ingest/csaf.ts | csaf.tcs-128 free-text range case stored with warning |

## Acceptance tests
- `tests/check/appliance-versions.tcs-128.test.ts`: the three orderings per comparator; `valid` true for `7.4`; false for `17.9.x`, `11.1.2-hX`, `""`; `matchAdvisory` with bad version → `skipped: invalid_version`.
- `tests/ingest/vendor-<v>.tcs-128.test.ts` (×3): fake fetch serves T1 index + doc; run → advisory rows with the vendor's stated affected ranges and fixed versions (asserted fields: component, affected, fixed_versions, source_id); ledger row `ok`; second run → 0 inserts/updates (D1 spy `tests/ingest/d1-spy.tcs-110.ts`); a doc `{"foo":1}` → warning in result, ledger `failed` terminal, 0 advisory writes; a doc with only non-catalog products → `empty`.
- `tests/ingest/csaf.tcs-128.test.ts`: cvelist row then vendor row → one advisory, vendor affected/fixed; vendor then cvelist → vendor kept; free-text version → row kept, no range, warning.
- `tests/routes/ledger-plan.tcs-128.test.ts`: EXPLAIN QUERY PLAN at 10,000 seeded ledger rows per table: no `SCAN <ledger>`; uses `idx_*_state_next`.
- `tests/check/appliance-check.tcs-128.test.ts`: POST /v1/check FortiOS KEV → `exploited:true`; all 7 aliases resolve; FortiWeb / Prisma Access → `unknown_product`.

## QA screens
None: no UI change. API probe only: `POST https://tocsin.sh/v1/check` (product FortiOS) and `GET https://tocsin.sh/v1/status` shows the 3 new sources with ledger counts.

## Entry points
- POST /v1/check (existing): touched — product names resolve to the new catalog rows; test appliance-check.
- GET /v1/status and /status (existing): touched via LEDGER_TABLES; covered by status-ledger regression.
- Watchlists / stack lists: no change, because the dependency-match pass keys on `(ecosystem,name)` and picks up new product rows with no code.
- Docs/skills: regenerated by generators (T7).

## Tables looked at
- `python_runtime_records`, `node_runtime_posts`: per-source ledgers of another source; the ledger-per-source pattern is the ticket's explicit ask ("Each source has a ledger table"), so they are the template, not the store.
- `advisories` / `advisory_sources`: hold advisories, not fetch state of vendor documents.
- `sources.config_json`: holds the cursor knob only; per-document state with retry needs rows.
- `osv_id_checks`: OSV-specific id recheck ledger; keyed on OSV ids with OSV semantics.
New tables (area: ingest ledgers) in migrations/0042_vendor_appliances.sql: vendor_fortinet_docs, vendor_cisco_docs, vendor_paloalto_docs. Readers: the ingester (due read) and /v1/status (grouped counts).

```pr-body-requires
TEST-CHANGE: tests/check/product.tcs-124.test.ts <- Tests that must change
TEST-CHANGE: tests/cron/run.tcs-2.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/site-freshness.tcs-35.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/site-plan.tcs-10.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/site.tcs-10.test.ts <- Tests that must change
TEST-CHANGE: tests/routes/status-ledger.tcs-50.test.ts <- Tests that must change
## Live feeds <- T1 (real URL and format per vendor, or the nearest official feed)
```

KIND: feature


## Design collision check (BH-5791)

Checked 4 listed and 0 derived symbols against main 696c80db6f21..696c80db6f21 and 0 open PRs.
- `none`: no checked symbol changed after the base.

## Size
FILES: 10
LINES: 850
DIFF_KB: 260
SIZE: L
