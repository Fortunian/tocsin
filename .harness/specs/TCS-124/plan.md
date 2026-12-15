# TCS-124 plan: product namespace tracer for 20 products (rollout #123, wave 1 of 6)

Thread read newest first at 2026-12-15T03:37:05Z: 1 comment (Lior, 2026-12-15T02:21:03Z). The thread does not put the work on hold, make it manual or say it is done. Nothing is on origin/main since the ticket was filed: `git log origin/main --since=2026-12-15T02:20:34Z` shows only 95b9cb9 (TCS-130) and e3b59e5 (TCS-111). Neither touches a product namespace, `product_catalog`, `cvelist` or `dotted`.

CODEGRAPH: not available on this box, so the callers below come from grep. VERIFICATION MAP: absent in this repo. Routes were found by reading `src/app.ts` and `src/routes/`.

## Spec changes from comments

- 7721003881, liorwn (2026-12-15T02:21:03Z): adds the shared rollout rules to this wave. Each rule and the task that delivers it:
  - Product rows are `advisories` rows with `ecosystem='product'` and `component='<vendor>:<product>'`, and ranges stay OSV-shaped. The candidate query and `src/queue/dependency-match.ts` keep their shape: T5, T7.
  - One CVE that affects N catalog products makes N rows with `source_id='<CVE>|<vendor:product>'`, and every row shares `cve_primary`: T4.
  - Ingestion is catalog-driven, so only enabled `product_catalog` rows are written: T4.
  - An unresolved product is reported as `skipped` with reason `unknown_product` and never as clean: T7.
  - A record whose versions do not parse is stored as "may affect you, check the advisory" and is never dropped: T4, T7.
  - The ingester writes in bounded batches through `withD1Retry`, reads a delta, and has a per-tick write cap in `config_json`: T4.
  - History backfills do not run in the cron: T4. See ASSUMPTIONS A3.
  - Surfaces are updated through the generators only: T10, T11.
  - No test and no proof writes to a client-visible surface: all tests use a fake fetch and a local D1.
  - Fetch the live feed once and record the real URL, format and fixture. Use the nearest official feed if the named one differs, and say so in the PR body: T3. The PR body carries `## Feed`.
  - The comment changes the location of the candidate query. It names `src/check/match/candidates.ts`, but the real file is `src/check/candidates.ts`. The plan uses the real path.

## Sibling claims (not touched)

`/root/harness/state/claims/tocsin/` is empty, so no sibling build is live. Open PR #132 (TCS-126, wave 3) is CONFLICTING with main. It holds migration number 0037 and edits these files: `src/watchlists/filter.ts` (the `parseDelivery`/`DeliverySetting` hunk only), `tests/worker/migrations.tcs-1.test.ts` (one line in the migration list), `docs/RETENTION.md` (the settings, deliveries and send_counters paragraphs), `docs/API.md` and `src/app.ts`. This plan does not touch `src/app.ts`. It uses migration number 0039.

## ASSUMPTIONS

- A1. Feed. The ticket names the "delta releases" of `CVEProject/cvelistV5`. Those are hourly zip assets, and a Worker has no zip reader. The live probe on 2026-12-15 found these facts:
  - `cves/delta.json` holds only the last upstream fetch. In the last 200 fetches the gap was 5.4 to 40 minutes, so polling it every 10 minutes loses changes.
  - `cves/deltaLog.json` is 24.9 MB, too large for one tick.
  
  I use the GitHub commits API of the same official repo instead: `GET https://api.github.com/repos/CVEProject/cvelistV5/commits?since=<iso>`, then `GET .../commits/<sha>` for the changed file list, then `https://raw.githubusercontent.com/CVEProject/cvelistV5/<sha>/<path>` for each CVE record. Each upstream run is one commit (for example `bf7bc25ffe`, "11 changes (7 new | 4 updated)"). This read has no gaps. Other reading: unzip the hourly release asset. That needs a zip parser in the Worker. The PR body states this choice under `## Feed`.
- A2. The comparator registry. The ticket says to put `dotted` "in the `COMPARATORS` map". A key `dotted` in `COMPARATORS` would make `dotted` an accepted `/v1/check` ecosystem name. I add `dotted` to a second map in the same file (`NAMED_COMPARATORS`, keyed by the comparator name a catalog row stores). `COMPARATORS` stays keyed by ecosystem. Other reading: a literal `COMPARATORS.dotted` key that is filtered out of `supportsEcosystem`.
- A3. History. Lior's rule is "History backfills run through the existing Actions import route, not in the cron". The ticket's post-deploy proof is "nginx at an old version returns a known CVE". A forward delta alone cannot satisfy that proof. The cvelist `config_json` seeds `seed_cve_ids`: one real CVE id per catalog product, the same records the vendor/product strings were taken from. The cron fetches each one once and skips an id already stored, which is a dedup before the fetch. This is about 20 fetches in total, inside the per-tick cap. It is not a history backfill, and coverage stays `complete: false`. Other reading: add a cvelist mode to `/internal/import` and an Actions job. That is the history work of a later wave.
- A4. Coverage. "Reports product coverage since the cvelist cursor start" is implemented as `{ ecosystem: "product", since: sources.cvelist.coverage_since, complete: false }`. `complete` becomes true only when a `backfill` row `product` has `done_at`, and a later wave writes that row. So a product with no finding is `skipped` as `partial_coverage` and never counted as clean. Other reading: `complete: true` after the first tick, which would call products clean with no history.
- A5. A disabled catalog row, or an alias of one, answers `unknown_product`, the same as a name with no alias row. The ticket defines only that reason.
- A6. Free-text versions. A CNA entry whose bounds fail the product's comparator is stored as one range with the raw strings in the mapped slots. The run adds a warning that names the CVE and the product. At check time `inRange` returns undefined, so the advisory is in `skipped` with reason `invalid_range` and its id. That is the existing "could not check, see the advisory" state. Other reading: a new range flag in the schema.
- A7. CNA-to-catalog resolution. A CNA entry resolves only through the exact lowercased pair alias `"<vendor>|<product>"`, or through a `cpes[]` entry whose CPE vendor:product is a catalog id. It never resolves on the product name alone. Many vendors ship a product called "Vault" or a "Jenkins … Plugin", so a name-only match would write false advisories.
- A8. `KNOWN_ECOSYSTEMS` is derived from the `COMPARATORS` keys minus the release-scoped bases (`Alpine` and `Debian` need a release suffix), plus the settings row `watchlists.extra_ecosystems` (a comma list). The row is not seeded, so an absent row means an empty list and no row is added to the settings count that #132 edits. This adds `Maven`, `NuGet`, `Hex` and `Pub` to the watch-list ecosystems. OSV already ingests those (migration 0024). `docs/API.md` line 179 gets that list. Other reading: keep the exact 12-name set, but then the set cannot be derived from the map.
- A9. The MCP surface. `tocsin_check` has no `dependencies` input today. A description-only edit would claim something the tool cannot do (D5). So I add an optional `products: [{name, version}]` input that maps to `ecosystem: "product"`.
- A10. Product advisories enter the public feed and the existing webhook lists whose filter does not exclude them, the same as any new source. A list with an `ecosystems` filter does not get them, because `product` is not in its set.
- A11. Rejected CVEs. A REJECTED record writes no new row. If rows of that CVE exist, the run adds a warning and leaves them. Withdrawn handling for products is a later wave.

## Tables looked at

- `sources`: one row per ingester, not per product. Holds `cvelist` and its knobs. It does not fit the catalog.
- `settings`: key/value knobs. A product with an alias list and a comparator is a record, not a setting.
- `backfill`: one row per ecosystem history run. It has no vendor, product or comparator.
- `advisories` and `advisory_sources`: hold the product advisories themselves (no new advisory table, as the comment requires). They are not a catalog of products we watch.
- `watchlist_dependencies`: the dependencies of a user's list. They are user data, not a reference catalog.

New: `product_catalog` and `product_aliases`, as the ticket specifies. Readers: the cvelist ingester (T4) and `POST /v1/check` (T7). Retention: fixed reference rows with no delete job, the same rule as `sources`. Each table gets a new section in `docs/RETENTION.md` (T1).

## Entry points

- `POST /v1/check` (the existing check route): touched. `{ecosystem:"product"}` dependencies are accepted (T7).
- MCP `tocsin_check`: touched. Optional `products` input (T10).
- `llms.txt` (`src/routes/discovery.ts`): touched. One line on product checks (T10).
- Skill (`skills/tocsin/SKILL.md` and its generated copies): touched. One paragraph (T10).
- `/docs` (generated from `docs/API.md` and the fragments): touched (T11).
- `GET /v1/status` and `/status`: no code change, because they list every `sources` row. `cvelist` appears there when its row exists.
- CLI `tocsin check`: no change, because it sends lockfiles and runtimes. A product flag is not in this wave's scope.
- Watch lists: no change in behavior. Watch lists are out of scope. Only the `KNOWN_ECOSYSTEMS` seam is added (T9).
- GitHub Action, site home and the feed: no change, because they read `advisories` as is.

## Shared files

- `docs/API.md`: one include-marker line in `### Check`, plus the ecosystems list on line 179 (A8). Reason: the folder `docs/api/products/` is created here (T11), so later waves edit only their own fragment.
- `docs/RETENTION.md`: 2 new short sections (`product_catalog`, `product_aliases`) placed after the `sources` section. #132 edits other paragraphs of this file. No folder exists yet, so rule 5 applies.
- `tests/worker/migrations.tcs-1.test.ts`: becomes a reader of `tests/worker/migrations.d/` and `tests/worker/sources.d/` (T12). After this merges, #132 adds the file `migrations.d/0037_email_delivery.sql` and does not edit a list.
- `src/watchlists/filter.ts`: only the `KNOWN_ECOSYSTEMS` lines (1 to 14). #132 edits `parseDelivery` (lines 26 to 52).
- `src/check/coverage.ts`: one `product` branch in `coverageOwner`/`coverageFor` (A4). Reason: `coverageFor` is the one function that builds the coverage block of every check. A new file cannot add an ecosystem to its output without a second coverage path.
- `src/check/run.ts`: the product split and 2 statements added to the existing `db.batch` in `runCheck` (T7). Reason: the check must stay one D1 round trip, and only `runCheck` owns that batch. The product SQL and matching logic live in `src/check/candidates.ts` and `src/check/match/`, so the edit to `run.ts` is only the call sites.
- `src/ingest/registry.ts`: one import line and one `cvelist` key in the `defaultRegistry` literal. Reason: `runIngesters` reads only this map, so a new source must be listed in it. The ingester itself is the new file `src/ingest/cvelist.ts`.

## Changed symbols

- format `migrations/0039_product_catalog.sql`: new tables `product_catalog` and `product_aliases`, 20 seeded products, their aliases, and the `sources` row `cvelist`.
- function `cvelist` (Ingester, `src/ingest/cvelist.ts`): new.
- function `normalizeCveRecord` (`src/ingest/cvelist-normalize.ts`): new. Maps a CVE 5 record to `AdvisoryInput[]`.
- function `listCommits` / `commitFiles` / `fetchRecord` (`src/ingest/cvelist-client.ts`): new. The one seam for cvelistV5 reads.
- function `productAliasKey` and SQL `PRODUCT_SQL` (`src/ingest/product-catalog.ts`): new.
- function `defaultRegistry` (`src/ingest/registry.ts`): gains `cvelist`. callers: left alone: `runIngesters` reads it unchanged.
- function `dottedComparator` (`src/check/match/dotted.ts`): new.
- function `matchAdvisory` (`src/check/match/index.ts`): new optional third parameter `cmp?: Comparator`. With it, the matcher uses that comparator and skips `comparatorFor`. callers: left alone: `src/queue/dependency-match.ts` and `src/check/run.ts` (non-product) pass 2 arguments and keep the same behavior.
- function `NAMED_COMPARATORS` and `matcherEcosystems()` (`src/check/match/index.ts`): new exports.
- function `runCheck` (`src/check/run.ts`): `product` dependencies are resolved and matched. The other paths are unchanged.
- function `coverageFor` (`src/check/coverage.ts`): an entry for `product`.
- SQL `PRODUCT_RESOLVE_SQL` and `PRODUCT_CANDIDATE_SQL` (`src/check/candidates.ts`): new. `CANDIDATE_SQL` is unchanged.
- format `schema/advisory.v1.json`: optional `product {vendor, product, cpe?}`.
- function `KNOWN_ECOSYSTEMS` → `knownEcosystems(extra)` (`src/watchlists/filter.ts`), and `parseWatchlistBody(body, maxUrlLength, extraEcosystems = [])`. callers: `src/routes/watchlists.ts` passes the settings list.
- route `POST /v1/check`: accepts `ecosystem: "product"`. No handler code change.
- format `docs/api/products/*.md` and the gen-docs include marker `<!-- include docs/api/products -->`.
- format `tests/worker/migrations.d/` (one empty file per migration, named for it) and `tests/worker/sources.d/<id>.json` (`{"config_json": "..."}`).
- verb MCP `tocsin_check`: optional `products` input.

## Design collisions

- `parseWatchlistBody` / `src/watchlists/filter.ts`: combine. #132 changes `parseDelivery` and `DeliverySetting`. This plan changes `KNOWN_ECOSYSTEMS` and adds a trailing optional parameter to `parseWatchlistBody`. The hunks are separate.
- format `tests/worker/migrations.tcs-1.test.ts` list: combine. When #132 rebases on this change, it drops its edit to the list line and adds `tests/worker/migrations.d/0037_email_delivery.sql`. If that file is missing, the guard fails and names the file.
- `schema/advisory.v1.json`: combine — #132 (27576ac35109) does not change the schema file; the match is the schema link inside the regenerated `site/docs.generated.ts`. T6 adds the optional `product` object, then the later rebase reruns `npm run gen:docs` so `site/docs.generated.ts` holds both #132's `docs/API.md` text and this plan's `docs/api/products` include.
- `POST /v1/check`: combine — #132 changes no check handler, `runCheck` or matcher code; it only mentions `/v1/check` in `docs/API.md` and in the `src/queue/dependency-match.ts` comment, where it adds email lists to the matcher input. T7 keeps `CANDIDATE_SQL` and `dependency-match.ts` unchanged and `matchAdvisory` keeps its 2-argument behavior, so #132's email-list matching runs as before and the two diffs touch separate hunks.

## Tasks

### T1. Migration 0039: catalog, aliases, cvelist source
Create `migrations/0039_product_catalog.sql`. The change is additive and uses no DROP.
- `product_catalog(id TEXT PRIMARY KEY, display_name TEXT NOT NULL, family TEXT NOT NULL, comparator TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, added_at TEXT NOT NULL)`.
- `product_aliases(alias TEXT PRIMARY KEY, product_id TEXT NOT NULL)` and `CREATE INDEX IF NOT EXISTS idx_product_aliases_product_id ON product_aliases(product_id)`.
- `family` (`software|appliance|os`) and `comparator` are validated in code (`src/ingest/product-catalog.ts`) and have no CHECK list, because the set grows.
- `INSERT OR IGNORE` seeds 20 rows. Every row is `family='software'` and `comparator='dotted'`. Each id is the CPE `vendor:product`:
  - f5:nginx, postgresql:postgresql, oracle:mysql, mariadb:mariadb, redis:redis, mongodb:mongodb, openssl:openssl, openbsd:openssh, apache:http_server, haproxy:haproxy
  - kubernetes:kubernetes, docker engine (CPE to verify, for example mobyproject:moby), linuxfoundation:containerd, elastic:elasticsearch, rabbitmq (CPE to verify), apache:kafka, grafana:grafana, gitlab:gitlab, jenkins:jenkins, hashicorp:vault
- Aliases come in three kinds:
  - the catalog id itself;
  - user names (for example `nginx`, `postgres`, `postgresql`, `httpd`, `apache2`, `k8s`);
  - one CNA pair alias `"<cna vendor lowercased>|<cna product lowercased>"` per real CVE record read.
- The builder takes every CNA vendor/product string and every CPE id from a real record fetched in T3. The header lists the CVE id each one came from. No string comes from memory.
- `INSERT OR IGNORE INTO sources (id, kind, enabled, config_json) VALUES ('cvelist','cvelist',1, '<json>')`. The config holds `max_commits_per_tick` 20, `max_records_per_tick` 150, `max_writes_per_tick` 200, `file_pages_per_tick` 5, and `seed_cve_ids` [the T3 CVE ids].
- The header states the readers, the indexes with the query each serves, the EXPLAIN proof (T13) and the row counts in 12 months: catalog under 200 rows, aliases under 3,000 rows.
- `docs/RETENTION.md` gets 2 sections. Both tables hold fixed reference rows with no delete job, the same rule as `sources`.
VALIDATE: `npx vitest run --project api tests/worker/migrations.tcs-1.test.ts tests/ingest/product-catalog.tcs-124.test.ts`. The second file asserts 20 enabled rows, every `comparator` in `NAMED_COMPARATORS`, every `family` in the valid set, an alias row for each catalog id, and that a re-run of 0039 adds 0 rows.
SATISFIES: "Migration: product_catalog (…) and product_aliases (…, index on product_id). Retention: fixed reference rows, no delete job, … add both to docs/RETENTION.md" and "Seed 20 products with aliases … from real CVE records".

### T2. Catalog helpers
Create `src/ingest/product-catalog.ts` with these parts:
- `FAMILIES` and `isFamily`.
- `productAliasKey(s)`: trim and lowercase.
- `cnaPairKey(vendor, product)`: `"<v>|<p>"`, lowercased and trimmed.
- `PRODUCT_SQL.resolveAliases`: `SELECT a.alias, a.product_id, c.comparator FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id WHERE a.alias IN (SELECT value FROM json_each(?)) AND c.enabled = 1`.
VALIDATE: `npx vitest run --project api tests/ingest/product-catalog.tcs-124.test.ts`. It asserts that "Postgres " resolves to `postgresql:postgresql` (inverse case, D17), that a disabled row resolves to nothing, and that `cnaPairKey("F5","NGINX Open Source")` equals the seeded alias.
SATISFIES: "Resolution goes through product_aliases with one indexed read" and "a source writes only for products that are enabled in product_catalog".

### T3. Live feed probe and real fixtures
Fetch the live feed once and record the results in `tests/fixtures/cvelist/README.md`: the URLs, the fetch time and the format.
- `commits-page.json` (trimmed to 3 commits).
- `commit-<sha>.json` (a real commit with its `files[]`).
- One real CVE 5 record for each of at least 3 catalog products (nginx, PostgreSQL, OpenSSL).
- One real record of a product outside the catalog, for the negative case.
- One record with 2 catalog products. If no real record has that, take a real record and add one affected entry. The README says so and names the source CVE.
- One real record with free-text versions (for example `"version": "unspecified"` or "n/a").
The same reads give the CNA vendor/product strings and the seed CVE ids for T1.
VALIDATE: `ls tests/fixtures/cvelist/*.json | wc -l` is 7 or more, and `grep -c "https://" tests/fixtures/cvelist/README.md` is 4 or more.
SATISFIES: comment 7721003881, "Each wave starts by fetching its live upstream feed once and recording the real URL, format and one real fixture under tests/fixtures/<source>/".

### T4. The cvelist source
- `src/ingest/cvelist-client.ts` is the only file that reads the cvelistV5 URLs. It uses the injected `ctx.fetch`. It sends the `Authorization: Bearer` header only when `GITHUB_TOKEN` is set. A non-2xx answer throws `GithubHttpError` (reused from `github-advisories.ts`).
- `src/ingest/cvelist-normalize.ts`: `normalizeCveRecord(record, resolved)` returns `{docs: AdvisoryInput[], warnings}`. It keeps only `containers.cna.affected[]` entries with an affected status whose pair alias or `cpes[]` resolves.
  - Range mapping:
    - `version` + `lessThan` → `{introduced, fixed}`;
    - `version` + `lessThanOrEqual` → `{introduced, last_affected}`;
    - `version` alone → `{introduced: v, last_affected: v}`;
    - `version` "0" or "*" means from the beginning.
  - `fixed_versions` is the `lessThan` values.
  - A bound that fails the product's comparator is kept raw, with a warning (A6).
  - One doc per product (entries of one product merge into one doc):
    - `ecosystem` is `product`;
    - `component` is `<vendor:product>`;
    - `product` is `{vendor, product, cpe?}`;
    - `severity` comes from the CNA CVSS (4.0, then 3.1, then 3.0) and then the ADP CVSS, through `labelFromScore`, else `unknown`;
    - `summary` is the English description, `references` are the record URLs, and `sources[0]` is `{source:"cvelist", source_id:"<CVE>|<vendor:product>", url:"https://www.cve.org/CVERecord?id=<CVE>"}`;
    - `action` is deterministic: "Upgrade <display_name> to <lowest fixed> or later." or "Check the advisory: the affected versions are not machine-readable.";
    - `published_at` and `modified_at` come from `cveMetadata`.
  - A REJECTED record makes no doc (A11).
- `src/ingest/cvelist.ts`, the Ingester `cvelist`:
  1. Read the KV `cursor:cvelist` value `{sha, date, pending?: {sha, next}}`.
  2. If there is no cursor: list 1 commit, store it as the cursor, and set `coverage_since` with `SET_COVERAGE_SQL` (only NULL is ever written).
  3. Process the `seed_cve_ids` not yet stored. For each id: a PK range seek `SELECT 1 FROM advisory_sources WHERE source='cvelist' AND source_id >= ?1 AND source_id < ?2 LIMIT 1`, with `?1 = '<CVE>|'` and `?2 = '<CVE>}'`. This is the dedup before the fetch.
  4. List the commits since `cursor.date`, oldest first, and drop every commit up to and including `cursor.sha`.
  5. For each commit, up to `max_commits_per_tick`: read the file pages (300 per page, up to `file_pages_per_tick`), keep the `cves/**/CVE-*.json` files that are not `removed`, and sort them.
  6. Process the files from `pending.next`. Fetch each record at that sha (count against `max_records_per_tick`).
  7. Resolve all the pair keys of the batch with one `PRODUCT_SQL.resolveAliases` read per batch.
  8. Upsert each doc through `withD1Retry(() => upsertAdvisory(...))`, and count writes against `max_writes_per_tick`.
  9. Advance the cursor to a commit only after all of its files are done. When a cap stops the run mid-commit, store `pending` and return `incomplete: true` and `deferred`.
  10. A fetch error or a record error goes in `errors`, and the cursor does not pass that commit.
  11. Write the KV cursor once, at the end of the run, after the D1 writes.
  
  The knobs are read with `posIntConfig` and code fallbacks in `CVELIST_DEFAULTS`, each with a comment that names its `config_json` key.
- Register `cvelist` in `defaultRegistry`.
VALIDATE: `npx vitest run --project api tests/ingest/cvelist.tcs-124.test.ts`. This runs through `runIngesters(env, defaultRegistry, …)` with only `cvelist` enabled and a fake fetch that throws on any unknown URL.
SATISFIES: "New source cvelist … reads the delta since its stored cursor, keeps the CNA affected entries whose vendor and product resolve to an enabled catalog row, maps lessThan / lessThanOrEqual / version …, and upserts one advisory per CVE and product. Seed its sources row and register it in defaultRegistry". Also comment 7721003881: "bounded batches through withD1Retry …, reads a delta …, per-tick write cap in config_json".

### T5. The `dotted` comparator
- Create `src/check/match/dotted.ts`.
  - It accepts `^v?\d+(\.\d+)*` followed by an optional suffix (`[-.+]?[A-Za-z][A-Za-z0-9.]*` or a letter run such as `1.1.1w` or `9.8p1`).
  - It compares the numeric parts one by one, and a missing part counts as 0.
  - A suffix that starts with `alpha|beta|rc|pre|dev` (any case) sorts before the bare release. Any other suffix (`p1`, `w`) sorts after it.
  - Two suffixes compare by their alpha runs, then their numeric runs.
- In `src/check/match/index.ts`, export `NAMED_COMPARATORS = { dotted: dottedComparator }` and `matcherEcosystems()`. `matchAdvisory` gets the optional `cmp` parameter.
VALIDATE: `npx vitest run --project api tests/check/dotted.tcs-124.test.ts`. The decision table has 2 or more cases on each side:
- `1.25.3 > 1.25.0`, `1.25 == 1.25.0`, `v1.28.3 == 1.28.3`;
- `9.8p1 > 9.8`, `9.8p1 < 9.9`, `1.1.1w > 1.1.1v`, `3.0.0-rc1 < 3.0.0`, `3.0.0-beta2 < 3.0.0-rc1`;
- invalid: `""`, `"n/a"`, `"unspecified"`, `"all versions"`, `"<1.2"`.
SATISFIES: "Comparator dotted (numeric dotted versions with an optional suffix) in the COMPARATORS map (src/check/match/index.ts). The catalog row names the comparator of each product."

### T6. Schema field
- Add an optional `product` object to `schema/advisory.v1.json`: `vendor` and `product` are required strings, `cpe` is an optional string, and `additionalProperties` is false.
- Add the matching type to `src/schema/advisory.ts`.
- Run `npm run gen:schema`.
VALIDATE: `npm run gen:schema -- --check` exits 0, and `npx vitest run --project api tests/schema/product.tcs-124.test.ts` accepts a doc with `product`, rejects `product: {vendor:"x"}`, and accepts a doc without `product`.
SATISFIES: "schema/advisory.v1.json: one optional object product {vendor, product, cpe?} (additive)."

### T7. `POST /v1/check` for products
- In `src/check/run.ts`, split out the dependencies with `ecosystem === "product"`.
- Add 2 statements to the existing `db.batch`, so the check is still one round trip:
  - `PRODUCT_RESOLVE_SQL`, which is `PRODUCT_SQL.resolveAliases`;
  - `PRODUCT_CANDIDATE_SQL`: `SELECT doc_json FROM advisories WHERE (component, ecosystem) IN (SELECT a.product_id, 'product' FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id WHERE a.alias IN (SELECT value FROM json_each(?)) AND c.enabled = 1)`. This has the same shape as `CANDIDATE_SQL`, served by `idx_advisories_component_ecosystem`.
  
  Both bind the JSON list of alias keys, chunked by `CHUNK_SIZE`.
- A product dependency with no resolved row goes to `skipped` as `{dependency, reason: "unknown_product"}`.
- A resolved dependency is matched with an internal dep `{ecosystem: "product", name: <product_id>, version}` and `NAMED_COMPARATORS[comparator]`. An unknown comparator name gives `unsupported_ecosystem`. The affected item reports the caller's own dependency.
- `src/check/coverage.ts`: the `product` entry is described in A4. No extra statement: `SOURCE_COVERAGE_SQL` and `COVERAGE_SQL` are already in the batch.
- `CANDIDATE_SQL`, `src/check/candidates.ts` `candidateKeys` and `src/queue/dependency-match.ts` are unchanged.
VALIDATE: `npx vitest run --project api tests/check/product.tcs-124.test.ts`. It runs through `SELF.fetch("https://x/v1/check", POST JSON)` (D2).
SATISFIES: "POST /v1/check accepts {ecosystem:"product", name:"<alias or vendor:product>", version}. Resolution goes through product_aliases with one indexed read. The coverage block reports product coverage since the cvelist cursor start." Also comment 7721003881: "never reported as clean".

### T8. Seam: empty source modules for later waves
Create `src/ingest/vendor-fortinet.ts`, `src/ingest/vendor-cisco.ts`, `src/ingest/vendor-paloalto.ts` and `src/ingest/nvd-cpe.ts`. Each file holds a header comment that names its wave (#128 or #129) and `export {};`. None is registered, so no `sources` row points at it.
VALIDATE: `npm run typecheck` exits 0, and the test in T4 asserts that `Object.keys(defaultRegistry)` does not contain `vendor-fortinet`.
SATISFIES: "create one empty source module per later source (src/ingest/vendor-fortinet.ts, vendor-cisco.ts, vendor-paloalto.ts, nvd-cpe.ts)".

### T9. Seam: `KNOWN_ECOSYSTEMS` from the comparator map plus a DB list
- In `src/watchlists/filter.ts`, `knownEcosystems(extra: readonly string[])` returns `matcherEcosystems()` minus `RELEASE_SCOPED`, plus `extra`.
- `parseWatchlistBody` gets a trailing optional `extraEcosystems` parameter.
- `src/routes/watchlists.ts` reads `getSettingText(db, "watchlists.extra_ecosystems", "")` in the same `Promise.all` as the existing setting reads. This adds no sequential await.
- Remove the `DEFAULT_ECOSYSTEMS` import from filter.ts.
- Update `docs/API.md` line 179 (A8).
VALIDATE: `npx vitest run --project api tests/watch/known-ecosystems.tcs-124.test.ts`. It asserts these cases:
- `Maven` is accepted and `Alpine` is rejected;
- `product` is rejected with no settings row;
- `product` is accepted after `INSERT INTO settings (key,value) VALUES ('watchlists.extra_ecosystems','product')`, through `POST /v1/watchlists`;
- every name in the old 12-name set is still accepted.
SATISFIES: "make KNOWN_ECOSYSTEMS (src/watchlists/filter.ts) derive from the comparator map plus a DB-driven list, not a code constant".

### T10. Surfaces: llms.txt, MCP, skill
- `src/routes/discovery.ts`: one line in the check section, with an example `{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.25.3"}]}`.
- `workers/mcp/src/tools.ts`: add the optional `products: z.array(z.object({name, version})).max(100)`. `check()` maps it to `dependencies` with `ecosystem: "product"`.
- `workers/mcp/src/index.ts`: the `tocsin_check` description adds "or self-hosted products (nginx, PostgreSQL …)".
- `skills/tocsin/SKILL.md`: one paragraph. Then run `npm run gen:skills`.
VALIDATE: `npx vitest run --project mcp tests/mcp/check-products.tcs-124.test.ts`. It asserts that the posted body holds the product dependency. Also `npm run gen:skills -- --check` exits 0, and `npx vitest run --project api tests/routes/llms-product.tcs-124.test.ts` asserts that `/llms.txt` contains `"ecosystem":"product"`.
SATISFIES: "Surfaces: … llms.txt (src/routes/discovery.ts), the MCP tocsin_check description, the skills, through the generators."

### T11. Docs fragments
- `scripts/gen-docs.mjs`: before render, replace a line `<!-- include docs/api/products -->` in `docs/API.md` with the files of `docs/api/products/*.md` joined in name order. `--check` covers the result.
- Create `docs/api/products/01-cvelist.md` with the product check text: the request, `unknown_product`, the partial coverage, the 20 products, and the cvelist source with its feed link.
- Create one empty fragment for each later wave: `02-stack-watch.md`, `03-email.md`, `04-operating-systems.md`, `05-appliances.md` and `06-nvd-history.md`. Each holds only an HTML comment that names its ticket.
- Add the marker line to `docs/API.md` under `### Check`.
- Run `npm run gen:docs`.
VALIDATE: `npm run gen:docs -- --check` exits 0. `npx vitest run --project docs tests/docs/products-fragments.tcs-124.test.ts` asserts that the rendered docs contain the 01 fragment heading and that a temp fragment in a scratch copy shows up in the output.
SATISFIES: "Surfaces: docs/API.md source fragments" and "one docs fragment file per later wave".

### T12. Seam: split the migration guard lists
- Create `tests/worker/migrations.d/` with one empty file per migration, named exactly for it (0001 … 0036, 0038, 0039).
- Create `tests/worker/sources.d/<id>.json` with `{"config_json": "<exact seeded text>"}` for the 11 sources.
- Create the helper `tests/worker/seeded.tcs-124.ts`. It reads both folders through `import.meta.glob(…, { eager: true })`.
- `tests/worker/migrations.tcs-1.test.ts` takes its migration list from the helper. It asserts that the `d1_migrations` names equal the sorted entries and also equal the `env.TEST_MIGRATIONS` names, so a migration file with no entry fails. `SOURCES` and `SEEDED_CONFIG` also come from the helper.
- The 3 other tests that pin the source list read the same helper (see "Tests that must change").
- If `import.meta.glob` does not resolve in the workers pool, use this fallback: `vitest.config.ts` passes the folder names as a binding. That adds `vitest.config.ts` to the files to touch.
VALIDATE: `npx vitest run --project api tests/worker/migrations.tcs-1.test.ts`. Then do a mutation check (D1): `mv tests/worker/migrations.d/0039_product_catalog.sql /tmp/x`, run the test and confirm it is red, then put the file back.
SATISFIES: "split the exact migration list and the exact SOURCES list of tests/worker/migrations.tcs-1.test.ts into a folder with one small file per migration and per source that the test reads" and "The migration guard test still fails when a migration file has no entry."

### T13. EXPLAIN proof at volume
Create `tests/routes/check-plan.tcs-124.test.ts`. Seed 130,000 non-product advisories and 50,000 product advisories over 20 components, with multi-row batches of 500. Run `EXPLAIN QUERY PLAN` on `PRODUCT_RESOLVE_SQL` and `PRODUCT_CANDIDATE_SQL`, without ANALYZE and again after ANALYZE.
VALIDATE: `npx vitest run --project api tests/routes/check-plan.tcs-124.test.ts`. The resolve plan shows `SEARCH a USING INDEX sqlite_autoindex_product_aliases_1 (alias=?)` and `SEARCH c USING INDEX sqlite_autoindex_product_catalog_1 (id=?)`. The candidate plan shows `USING INDEX idx_advisories_component_ecosystem`. Neither plan has `SCAN advisories` or `SCAN a`.
SATISFIES: "EXPLAIN QUERY PLAN for the alias lookup and for the candidate query, at 130K seeded advisories plus 50K product rows, names an index and has no table scan."

### T14. Vendor contract test (off the PR path)
Create `tests/contract/cvelist.contract.tcs-124.test.ts` with 3 tests: the commits list shape, the commit `files[]` shape, and a raw record with `cveMetadata.cveId`. It skips unless `TOCSIN_CONTRACT=1`. A vendor error is a skip with a reason, not a failure.
VALIDATE: `npx vitest run --project contract tests/contract/cvelist.contract.tcs-124.test.ts` reports 3 skipped tests with `TOCSIN_CONTRACT` unset.
SATISFIES: comment 7721003881, "Repo iron rules apply" (scalable tests: one seam per vendor, a fake in the PR suite, a real-vendor contract suite).

## Files to touch

Product code:
- migrations/0039_product_catalog.sql
- src/ingest/product-catalog.ts
- src/ingest/cvelist-client.ts
- src/ingest/cvelist-normalize.ts
- src/ingest/cvelist.ts
- src/ingest/registry.ts
- src/ingest/vendor-fortinet.ts
- src/ingest/vendor-cisco.ts
- src/ingest/vendor-paloalto.ts
- src/ingest/nvd-cpe.ts
- src/check/match/dotted.ts
- src/check/match/index.ts
- src/check/candidates.ts
- src/check/run.ts
- src/check/coverage.ts
- schema/advisory.v1.json
- src/schema/advisory.ts
- src/watchlists/filter.ts
- src/routes/watchlists.ts
- src/routes/discovery.ts
- workers/mcp/src/tools.ts
- workers/mcp/src/index.ts
- scripts/gen-docs.mjs
- skills/tocsin/SKILL.md

Generated (by gen:schema, gen:docs, gen:skills):
- src/schema/advisory.validate.generated.js
- site/docs.generated.ts
- skills/codex/tocsin/SKILL.md
- skills/cursor/tocsin.mdc
- plugins/tocsin/skills/tocsin/SKILL.md

Docs:
- docs/API.md
- docs/RETENTION.md
- docs/api/products/01-cvelist.md
- docs/api/products/02-stack-watch.md
- docs/api/products/03-email.md
- docs/api/products/04-operating-systems.md
- docs/api/products/05-appliances.md
- docs/api/products/06-nvd-history.md

Tests and fixtures:
- tests/fixtures/cvelist/ (README.md plus 7 or more JSON files)
- tests/ingest/cvelist-fake.tcs-124.ts
- tests/ingest/cvelist.tcs-124.test.ts
- tests/ingest/product-catalog.tcs-124.test.ts
- tests/check/dotted.tcs-124.test.ts
- tests/check/product.tcs-124.test.ts
- tests/routes/check-plan.tcs-124.test.ts
- tests/routes/llms-product.tcs-124.test.ts
- tests/schema/product.tcs-124.test.ts
- tests/watch/known-ecosystems.tcs-124.test.ts
- tests/mcp/check-products.tcs-124.test.ts
- tests/docs/products-fragments.tcs-124.test.ts
- tests/contract/cvelist.contract.tcs-124.test.ts
- tests/worker/seeded.tcs-124.ts
- tests/worker/migrations.d/ (one empty file per migration)
- tests/worker/sources.d/ (one JSON file per source)
- tests/worker/migrations.tcs-1.test.ts
- tests/cron/run.tcs-2.test.ts
- tests/routes/site-freshness.tcs-35.test.ts
- tests/routes/site.tcs-10.test.ts

## Tests that must change

- `tests/worker/migrations.tcs-1.test.ts`: the migration list gains 0039 and the source list gains `cvelist`. The lists move to `tests/worker/migrations.d/` and `tests/worker/sources.d/` (the ticket's seam).
- `tests/cron/run.tcs-2.test.ts`: the default registry gains `cvelist`. The expected keys come from the `sources.d` helper.
- `tests/routes/site-freshness.tcs-35.test.ts`: there are 11 seeded sources, not 10. The `SOURCES` list and the counts come from the helper (`N of N`).
- `tests/routes/site.tcs-10.test.ts`: the `/v1/status` source ids gain `cvelist`. The list comes from the helper.

## Verify (run, not edited)

- `npm test` (all projects), `npm run typecheck`, `npm run gen:docs -- --check`, `npm run gen:skills -- --check`, `npm run gen:schema -- --check`, `npm run migrate:local`.
- `npx vitest run --project api tests/routes/check-plan.tcs-9.test.ts` (the unchanged `CANDIDATE_SQL` plan).


## Regression risk (not run here as a list; the full `npm test` covers them)

- `tests/check/` match and check suites: the `matchAdvisory` signature and the `runCheck` batch tail indexes.
- `tests/queue/` and `tests/watch/` suites: `parseWatchlistBody` and `dependency-match`.
- `tests/ingest/` and `tests/cron/` suites that call `runIngesters` or `scheduled()` without disabling every other source.
- `tests/launch/` suites: an 11th source in the status checks (the launch seeds disable the other sources).
- `tests/docs/` suites: the API.md code blocks.

## Failure modes

- Decision rule (does a CNA entry resolve to a catalog product?). Each case is `source: assumed` until T3 records the real strings.
  - Resolves: the pair `F5|NGINX Open Source`; the pair `PostgreSQL|PostgreSQL`; `cpes: ["cpe:2.3:a:openssl:openssl:*"]`; the same pair in another case (`f5|nginx open source`).
  - Does not resolve: `Jenkins Project|Jenkins Git Plugin`; `SomeVendor|Vault`; `n/a|nginx-ui`; `F5|NGINX Plus` (no alias); an entry of a disabled catalog row; an entry with `status: "unaffected"` only.
  - Test: `tests/ingest/cvelist.tcs-124.test.ts` "resolution table".
- Exit paths. Each one and the state it leaves:
  - A cap is hit: the cursor stays on the last full commit with `pending.next`. The result is `incomplete: true` with `deferred` set. Test: "cap mid-commit resumes, 0 duplicate writes".
  - A fetch fails with 403, 429 or 5xx: the error is recorded, the cursor does not move, and the D1 writes done before it stay (idempotent). Test: "403 on record keeps cursor".
  - The cursor sha is missing from the list (history rewritten): the run adds a warning and processes from `cursor.date`. Test: "missing cursor sha warns".
  - The first run: the cursor is set and `coverage_since` is set once. Test: "first run sets cursor and coverage_since".
- Writer/reader round-trip:
  - The KV `cursor:cvelist` JSON is written by `cvelist.ts` and read by `cvelist.ts`. Test: "run twice, second run reads the cursor and makes 0 writes".
  - The `source_id` `<CVE>|<vendor:product>` is written by the upsert and read by the seed dedup range seek. Test: "seed id stored makes 0 fetches".
  - The `docs/api/products` fragments are written by hand and read by gen-docs. Test: the T11 test.
- Alert or freeze blast radius: n/a. This change adds no alert and no freeze. A failed run sets `sources.last_error` for `cvelist` only.
- Defaults in prod:
  - `max_commits_per_tick` 20: about 6 upstream commits per hour, so there is spare room.
  - `max_records_per_tick` 150: about 20 changes per 10 minutes were seen.
  - `max_writes_per_tick` 200, `file_pages_per_tick` 5.
  - `seed_cve_ids`: the T3 ids (about 20).
  - `watchlists.extra_ecosystems`: absent, which means an empty list.
- Status evidence: `sources.cvelist.last_ok_at` shows that a tick finished with no errors. `last_warning` holds the free-text, rejected and missing-sha notes. The post-deploy probe is `/v1/status`.

## System invariants

- (a) Cross-run state.
  - The cursor is in KV `cursor:cvelist`. This is the repo convention: "KV for ingest cursors". It is written last, after the D1 writes. A lost KV write only re-reads commits, and an upsert of an unchanged doc writes nothing.
  - Idempotency is on `advisory_sources (source, source_id)`, which is the PK. `source_id` is `<CVE>|<vendor:product>`.
  - The seed dedup reads that PK.
  - The catalog and aliases are D1 tables with natural PKs.
- (b) External side effects.
  - The GitHub reads only fetch data. A failure records an error and the cursor does not move.
  - The D1 upsert comes before the cursor write. So "cursor moved past a record that was not written" cannot happen.
  - Without `GITHUB_TOKEN`, the reads go out with no auth header and are subject to the anonymous rate limit. A 403 is an error, not success.
- (c) Adversarial negatives for the CNA matcher (it gates published, client-visible rows). See the "does not resolve" list in Failure modes. A user lookup with `nginx-ui`, `vault-ui` or `jenkins-git` answers `unknown_product`.
- (d) Neighbors.
  - `runIngesters` runs `cvelist` in sequence with the other sources. Its D1 load is capped by `max_writes_per_tick` and wrapped in `withD1Retry`. On an overload it gets the existing TCS-117 rerun.
  - The KEV pass flags product rows by `cve_primary` with no new code.
  - The NVD pass enriches product rows that have no score. It already batches rows per CVE, so there is no extra NVD spend per product row.
  - The webhook enqueue and the feed see the new rows (A10).
  - `dependency-match` is unchanged and skips `product`, because no watch list holds it.

## Requirements coverage

| Ticket words | Task | Test |
|---|---|---|
| "product_catalog (id = vendor:product PRIMARY KEY, display_name, family in software\|appliance\|os, comparator, enabled, added_at)" | T1, T2 | tests/ingest/product-catalog.tcs-124.test.ts |
| "product_aliases (alias PRIMARY KEY, product_id, index on product_id)" | T1 | tests/routes/check-plan.tcs-124.test.ts, product-catalog.tcs-124 |
| "Retention: fixed reference rows, no delete job, same rule as sources; add both to docs/RETENTION.md" | T1 | review of docs/RETENTION.md (2 sections) |
| "Seed 20 products with aliases … from real CVE records, not from memory" | T1, T3 | product-catalog.tcs-124 (20 rows); the fixtures README names each source CVE |
| "New source cvelist … delta since its stored cursor … CNA affected entries … resolve to an enabled catalog row" | T4 | tests/ingest/cvelist.tcs-124.test.ts |
| "maps lessThan / lessThanOrEqual / version to OSV introduced / fixed / last_affected" | T4 | cvelist.tcs-124 "lessThan becomes introduced/fixed" |
| "upserts one advisory per CVE and product … Seed its sources row and register it in defaultRegistry" | T1, T4 | cvelist.tcs-124 (2 rows, then 0 writes), migrations.tcs-1 |
| "schema/advisory.v1.json: one optional object product {vendor, product, cpe?}" | T6 | tests/schema/product.tcs-124.test.ts |
| "Comparator dotted … The catalog row names the comparator" | T5, T7 | tests/check/dotted.tcs-124.test.ts, product.tcs-124 |
| "POST /v1/check accepts {ecosystem:"product", name:"<alias or vendor:product>", version}" | T7 | tests/check/product.tcs-124.test.ts |
| "Resolution goes through product_aliases with one indexed read" | T2, T7, T13 | check-plan.tcs-124 |
| "coverage block reports product coverage since the cvelist cursor start" | T7 | product.tcs-124 "coverage product since = cursor start, complete false" |
| "split the exact migration list and the exact SOURCES list … into a folder" | T12 | migrations.tcs-1 plus the mutation check |
| "KNOWN_ECOSYSTEMS … derive from the comparator map plus a DB-driven list" | T9 | tests/watch/known-ecosystems.tcs-124.test.ts |
| "one empty source module per later source (vendor-fortinet, vendor-cisco, vendor-paloalto, nvd-cpe)" | T8 | typecheck plus the cvelist.tcs-124 registry assertion |
| "one docs fragment file per later wave" / "docs/API.md source fragments" | T11 | tests/docs/products-fragments.tcs-124.test.ts |
| "llms.txt, the MCP tocsin_check description, the skills, through the generators" | T10 | llms-product.tcs-124, mcp check-products.tcs-124, gen:skills --check |
| NEGATIVE: "a fixed version is not returned" | T7 | product.tcs-124 |
| NEGATIVE: "unknown product comes back in skipped with reason unknown_product" / "never reported as clean" | T7 | product.tcs-124 (also a disabled row) |
| NEGATIVE: "free-text versions is stored with an unknown range and a warning" / "never dropped" | T4, T7 | cvelist.tcs-124 plus product.tcs-124 (`invalid_range` skip) |
| NEGATIVE: "1 product outside the catalog" makes no row | T4 | cvelist.tcs-124 (exactly 2 rows) |
| NEGATIVE: the candidate query and dependency-match "must not change shape" | T7 | existing tests/routes/check-plan.tcs-9 and tests/queue/* stay green, and `CANDIDATE_SQL` is not in the diff |
| NEGATIVE: "History backfills … not in the cron" | T4 (A3) | cvelist.tcs-124: a first run fetches only seed ids and new commits, never a listing of older history |
| "withD1Retry … per-tick write cap in config_json" | T4 | cvelist.tcs-124 "cap mid-commit" |
| "The migration guard test still fails when a migration file has no entry" | T12 | the mutation check in the T12 VALIDATE |
| "After deploy: POST https://tocsin.sh/v1/check for nginx … /v1/status lists cvelist" | T1 (seed ids), T4 | post-deploy probe (not verified here: no prod deploy from this box) |

## Acceptance tests

- `tests/ingest/cvelist.tcs-124.test.ts`. The production entry is `runIngesters` with only `cvelist` enabled and a fake fetch (`tests/ingest/cvelist-fake.tcs-124.ts`) that throws on an unknown URL. It asserts these cases:
  - The fixture record with 2 catalog products and 1 product outside the catalog makes exactly 2 `advisories` rows with `ecosystem='product'`. Their `source_id` values are `<CVE>|f5:nginx` and similar, and they share `cve_primary`.
  - A second run makes 0 writes, and `upserted` is 0.
  - A `lessThan` entry becomes `{introduced, fixed}` and `fixed_versions` holds the `lessThan` value. `lessThanOrEqual` becomes `last_affected`.
  - The free-text record is stored with the raw bounds, and `last_warning` names the CVE.
  - The resolution table from Failure modes.
  - With the cap set to 1 write, the run is incomplete. The next run finishes it with 0 duplicate rows.
  - A 403 on a record keeps the cursor.
  - The first run sets the cursor and `coverage_since`.
  - A seed id that is already stored makes 0 fetches.
  - The fake records 0 requests to hosts other than api.github.com and raw.githubusercontent.com.
- `tests/check/product.tcs-124.test.ts`, through `SELF.fetch` `POST /v1/check`:
  - `postgres` at an affected version returns the advisory with `fixed_in`.
  - At the fixed version it is not in `affected`.
  - `nginx-ui` is in `skipped` with `unknown_product`. A disabled product is also `unknown_product`.
  - The free-text advisory gives `invalid_range` with its id.
  - `coverage` has `{ecosystem:"product", since:<cursor start>, complete:false}`.
  - An npm dependency in the same body is still matched (no regression).
- `tests/routes/check-plan.tcs-124.test.ts`: the T13 assertions.
- `tests/check/dotted.tcs-124.test.ts`: the T5 table.
- `tests/watch/known-ecosystems.tcs-124.test.ts`: the T9 cases.
- `tests/schema/product.tcs-124.test.ts`, `tests/mcp/check-products.tcs-124.test.ts`, `tests/routes/llms-product.tcs-124.test.ts`, `tests/docs/products-fragments.tcs-124.test.ts`: as given in their tasks.
- `tests/worker/migrations.tcs-1.test.ts`: the guard and its mutation check.
- `tests/contract/cvelist.contract.tcs-124.test.ts`: off the PR path.
- Post-deploy (a NOTE, not verified here):
  - `curl -s -H 'Content-Type: application/json' -d '{"dependencies":[{"ecosystem":"product","name":"nginx","version":"<old version>"}]}' https://tocsin.sh/v1/check | jq '.affected[0].fixed_in'` is not null.
  - `curl -s https://tocsin.sh/v1/status | jq '.sources[] | select(.id=="cvelist") | .last_ok_at'` is recent.

## QA screens

- `/v1/check` (API): POST a product dependency, then read `affected`, `skipped` and `coverage`.
- `/status`: the `cvelist` row shows with its last run.
- `/docs`: the product check section renders.
- `/llms.txt`: the product example line.

```pr-body-requires
## Feed <- comment 7721003881 (real URL and format, and the nearest-feed deviation A1)
## ASSUMPTIONS <- plan ASSUMPTIONS section
TEST-CHANGE: <- Tests that must change (4 files)
```

## Design collision check (BH-5791)

Checked 17 listed and 0 derived symbols against main 95b9cb9ffacb..95b9cb9ffacb and 1 open PRs.
- `schema/advisory.v1.json` (function, listed): PR #132 27576ac35109, (text match). Resolution: combine.
- `POST /v1/check` (function, listed): PR #132 27576ac35109, (text match). Resolution: combine.

## Size
FILES: 24
LINES: 900
DIFF_KB: 260

KIND: feature
SIZE: L
