# TCS-140 plan: stack and product checks never report clean for range-less advisories, bad versions or dropped OS lines

Ticket: Fortunian/tocsin#140 (labels `ai-build`, `hotfix`). Part of #123.
Thread: 0 comments on 2026-12-15T16:2xZ. The issue body is the whole spec.
Already on main? `git log origin/main --since=2026-12-15T15:34:05Z` shows no commit. `git log origin/main -S check_advisory` is empty. Nothing in the scope is on main at 8c5903f.

CROSS-REPO-READ: CVEProject/cvelistV5

## Spec changes from comments
none

## Scope

One PR for all 7 items of the ticket. The declared size (below) is under the tocsin size gate (`bin/size-threshold.sh tocsin` = 1200 lines, 30 files), so no slice.

1. Range-less product advisories are "check the advisory", never clean. The cvelist normalizer reads `defaultStatus: affected` with `unaffected` entries, and the `">= X, < Y"` text form, into real ranges. Stored rows are re-derived through the existing idempotent product backfill.
2. Product versions are validated with the catalog comparator before any candidate read. A bad version is `invalid_version` on every surface. The `dotted` comparator learns pre-release tags. Documented distro and edition suffixes are stripped, and the response states the stripped form.
3. The stack route returns the OS parser's skipped lines in `unresolved`. The CLI reads and sends the `os:` section, or exits 3.
4. Product advisory severity falls back to ADP CVSS. A stack list lets `unknown` severity pass `min_severity`, marked `unscored`.
5. `stack detect`: MariaDB, version suffixes, five new probes, and failed probes are listed.
6. The stack YAML reader caps line length (knob row) and drops the two quadratic regexes.
7. `GET /v1/products` gets the existing `rateLimit`.

## Files to touch

Product code:
- `src/ingest/cvelist.ts`
- `src/check/match/types.ts`
- `src/check/match/index.ts`
- `src/check/match/dotted.ts`
- `src/check/product.ts`
- `src/check/run.ts`
- `src/queue/dependency-match.ts`
- `src/routes/watchlists-stack.ts`
- `src/watchlists/stack.ts`
- `src/routes/products.ts`
- `packages/cli/src/stack.ts`
- `packages/cli/src/api.ts`
- `migrations/0048_stack_hardening.sql` (new)

Tests and fixtures (new, per-ticket):
- `tests/fixtures/cvelist/CVE-2024-23897.json` (new, copy of the saved download)
- `tests/fixtures/cvelist/CVE-2024-31449.json` (new)
- `tests/fixtures/cvelist/CVE-2024-24557.json` (new)
- `tests/fixtures/cvelist/README.md` (3 new table rows, sorted place)
- `tests/check/product-rangeless.tcs-140.test.ts` (new)
- `tests/check/product-version.tcs-140.test.ts` (new)
- `tests/check/product-severity.tcs-140.test.ts` (new)
- `tests/watch/stack-os.tcs-140.test.ts` (new)
- `tests/watch/stack-yaml.tcs-140.test.ts` (new)
- `tests/routes/products.tcs-140.test.ts` (new)
- `tests/cli/stack.tcs-140.test.ts` (new)
- `tests/mcp/stack-version.tcs-140.test.ts` (new)
- `tests/worker/migrations.d/0048_stack_hardening.txt` (new, empty: the migration list test reads this folder by glob)
- `tests/cli/stack.tcs-125.test.ts` (see Tests that must change)

Fixture source: the PLAN session fetched the three records live on 2026-12-15 from `https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/2024/<n>xxx/<id>.json`. EXECUTE has no egress (README of tests/fixtures/cvelist). Copy them unchanged from `/root/harness/builds/tocsin-TCS-140-202612151620/fixtures-cvelist/`:

| File | sha256 (prefix) | dateUpdated |
|---|---|---|
| CVE-2024-23897.json | a98bd5ea5ffe4cf8 | 2025-10-21T23:05:25.971Z |
| CVE-2024-24557.json | 672a46b8b98e76ab | 2025-05-15T15:27:27.082Z |
| CVE-2024-31449.json | 5ad6c913d8b471c4 | 2026-11-03T23:57:36.621Z |

What the records hold (read in PLAN, the tests rely on it):
- CVE-2024-23897 (Jenkins, alias `jenkins project|jenkins`): `defaultStatus: "affected"`; versions all `unaffected`: `0 lessThan 1.606`, `2.442 lessThan *`, `2.426.3 lessThan 2.426.*`, `2.440.1 lessThan 2.440.*`. No CNA metrics. CISA-ADP `cvssV3_1.baseScore` 9.8.
- CVE-2024-31449 (redis, alias `redis|redis`): affected text `">= 2.6, < 6.2.16"`, `">= 7.0.0, < 7.2.6"`, `">= 7.3.0, < 7.4.1"`. CNA cvssV3_1.
- CVE-2024-24557 (moby, alias `moby|moby`): affected text `">= 25.0.0, < 25.0.2"` and `" < 24.0.9"` (leading space, no lower bound). CNA cvssV3_1.

## Tests that must change
- `tests/cli/stack.tcs-125.test.ts`: TCS-140 item 5 adds the `kubectl` and `psql` product probes (the "each probe parser reads its fixture output" case needs a fixture per probe) and keeps the OpenSSH suffix (`openssh` expected `9.6` becomes `9.6p1`).

## Sibling claims (not touched)
TCS-139 (mail hardening) holds `docs/API.md`, `migrations/0047_mail_alert_hardening.sql`, `src/mail/*`, `src/routes/{keys,status,unsubscribe,watchlists}.ts`, `tests/worker/migrations.d/0047_mail_alert_hardening.txt` and its tcs-139 tests. This plan edits none of them. The migration number is 0048 so it does not collide with 0047. The alert mail text (`src/mail/alert-text.ts`) is not changed: a "may affect" item carries the advisory's own "Check the advisory" action text, which the mail already prints.

## Shared files
- `tests/worker/migrations.d/`: one new empty file `0048_stack_hardening.txt`. The folder is one file per migration, so this does not edit the TCS-139 file in the same folder. The overlap is the folder only.
- `tests/worker/migrations.tcs-1.test.ts`: not edited. This plan only runs it (see `## Verify (run, not edited)`). The migration list change goes to the new file `tests/worker/migrations.d/0048_stack_hardening.txt` in the folder that this test reads by glob (BH-10004 option b).
- `tests/fixtures/cvelist/README.md`: the fixture provenance table of this folder. 3 rows added in sorted place, no other edit. Reason: the folder's README is the only provenance record its fixtures have.

## Tasks

### T1. Matcher: an empty product range is `check_advisory`, never clean (item 1, part 1)
- `src/check/match/types.ts`: add `"check_advisory"` to `SkipReason`.
- `src/check/match/index.ts` `matchAdvisory`: after the comparator and version checks, if `advisory.ecosystem === "product"` and `advisory.affected.length === 0`, return `{ affected: false, skipped: "check_advisory" }`. Other ecosystems keep today's behavior.
- `src/check/run.ts`: no logic change is needed for `/v1/check` (a skip reason already lands in `skipped[]` with `advisory_ids`). Add two optional fields to `AffectedItem`: `may_affect?: true` and `unscored?: true` (used by T7).
- `src/queue/dependency-match.ts` line 176-177: when `r.skipped === "check_advisory"`, push `{ ...affectedItem(dep, view, r), may_affect: true }`. The item has `fixed_in: null` and the advisory's own action ("Check the advisory: ..."). The pair then goes through the same `filterAccepts`, age rule and insert as an affected pair, so delivery stays exactly-once on `(watchlist_id, advisory_id)` (INSERT OR IGNORE on the deliveries PK).
VALIDATE: `npx vitest run --project api tests/check/product-rangeless.tcs-140.test.ts`
SATISFIES: Scope 1 "`matchAdvisory` returns `skipped: "check_advisory"` for a product advisory whose `affected` is empty, and the dependency-match pass delivers it as "may affect you""

### T2. Ingest: `defaultStatus` and the text range form (item 1, part 2)
In `src/ingest/cvelist.ts`:
- `CveAffected` gains `defaultStatus?: string`. `rangesOf(versions, defaultStatus?)` (the second argument is new; `docsOf` passes `a.defaultStatus`).
- Text form, for an `affected` entry whose `version` does not match `VERSION`: parse `^\s*(>=|<|<=|=)?\s*V(\s*,\s*(<|<=)\s*V)?\s*$` where V matches `VERSION`. `>= A, < B` gives `{introduced: A, fixed: B}`; `>= A, <= B` gives `{introduced: A, last_affected: B}`; `< B` alone gives `{introduced: "0", fixed: B}`; `<= B` alone gives `{introduced: "0", last_affected: B}`; `= A` or a bare A gives `{introduced: A, last_affected: A}`. Anything else (`>`, `!=`, words, three bounds) still returns `null` (check the advisory).
- `defaultStatus === "affected"`: the affected ranges are the gaps between the `unaffected` entries. Each unaffected entry is `[lo, hi)`: `lo` = `version` (`"0"` = from the start); `hi` = `lessThan` (`"*"` = no end; `"X.*"` = the next branch of X, so `2.426.*` = `2.427`). An unaffected entry with `lessThanOrEqual` or a bound that `parseDotted` cannot read makes the result `null`. Sort by `lo` with `compareDotted`, walk from `"0"`, and emit `{introduced: start, fixed: lo}` for each gap and `{introduced: start}` for an open end. `affected` entries of the same record are added as today. Jenkins gives `[1.606, 2.426.3)`, `[2.427, 2.440.1)`, `[2.441, 2.442)`.
- `defaultStatus` absent or `unaffected`: today's rule (only `affected` entries count).
- Re-derive of stored rows: no new code. `upsertAdvisory` is idempotent on `(source, source_id)` and rewrites only a changed doc. After deploy, one run of the existing `backfill-product` workflow (`gh workflow run backfill-product.yml -R Fortunian/tocsin`) re-reads every record through `docsOf`. The script restarts from the first record when the backfill row has `done_at` set (`scripts/backfill/cvelist-import.mjs:80`). Until that run, T1 already makes each stored range-less row `check_advisory`, so no stored row is silent in the gap. The PR body carries this as a post-deploy step.
VALIDATE: `npx vitest run --project api tests/check/product-rangeless.tcs-140.test.ts` (the `rangesOf` and `docsOf` cases on the 3 fixtures)
SATISFIES: Scope 1 "parse `defaultStatus` with `unaffected` entries, and the `>=, <` text form, into real ranges. Re-derive ranges for the product advisories already stored (idempotent on `(source, source_id)`)"

### T3. Versions: validate, pre-release order, documented strips (item 2)
- `src/check/match/dotted.ts`: the grammar becomes `v?N(.N)*` then an optional pre-release tag `[-.]?(rc|alpha|beta|pre)\.?N?`, then an optional post-release letter suffix `[a-z]+N?` (OpenSSL `w`, OpenSSH `p1`, today's rule). Order: numeric parts, then a pre-release sorts before no tag (`1.25.0rc1 < 1.25.0`; tag order `alpha < beta < pre < rc`, then the tag number), then the post-release suffix as today (`1.1.1 < 1.1.1w`, `9.6p1 < 9.6p2`). Every existing assertion in `tests/check/product.tcs-124.test.ts` stays true.
- `src/check/product.ts`: `resolveProducts` returns `{ deps, unknown, invalid }`. For each product dep with a catalog row, it runs `normalizeProductVersion(version, comparatorName)`:
  1. If the comparator accepts the version as is, keep it.
  2. Only for comparator `dotted`: strip ONE documented suffix and test again. The documented list (one exported const with a comment per entry, in `product.ts`): distro revision `-<digit>...` that contains `ubuntu`, `deb`, `el<digit>`, `fc<digit>`, `pgdg`, or `-r<digit>` (Alpine); `~...`; `+deb...`, `+ubuntu...`; edition `+ent`, `-ent`, `-ee`, `-ce`, `-MariaDB` (case-insensitive). On success the dep carries `version` = stripped form and `version_input` = the original text.
  3. Otherwise the dep goes to `invalid` with reason `invalid_version`.
  The appliance comparators (`fortios`, `iosxe`, `panos`) get no strip: their own `valid()` decides.
- `src/check/run.ts` `runCheck`: push each `products.invalid` dep to `skipped` as `{ dependency, reason: "invalid_version" }` before the candidate read. This runs whether or not a candidate exists. A stripped dep shows `version_input` in its `dependency` object in `affected[]` and `skipped[]`.
- `src/routes/watchlists-stack.ts`: an `invalid` item goes to `unresolved` as `{ product, version, reason: "invalid_version" }` and is not stored (same rule as an unknown product). A stripped item is stored with the stripped version.
- CLI (`packages/cli/src/stack.ts`): `stack check` already exits 3 on any `skipped`. `stack watch` exits 3 when `unresolved` OR `skipped` is non-empty, and prints each line.
- MCP (`workers/mcp/src/tools.ts`): no code change. `stackCheck` already maps every `skipped` entry to `unresolved` and says "Not clean". A new test proves it for `invalid_version`.
VALIDATE: `npx vitest run --project api tests/check/product-version.tcs-140.test.ts && npx vitest run --project mcp tests/mcp/stack-version.tcs-140.test.ts`
SATISFIES: Scope 2 "`resolveProducts` validates each version with the product's catalog comparator. A version that does not parse goes to `unknown` / `unresolved` with reason `invalid_version`, on `/v1/check`, the stack routes, the CLI (exit 3) and the MCP tool, whether or not a candidate advisory exists ... strip only documented distro and edition suffixes, stating the stripped form in the response"

### T4. OS lines reach `unresolved` (item 3)
- `src/routes/watchlists-stack.ts` `osDependencies` (`:77`): keep `parseOsPackages(...).skipped` and return it. Each skipped line becomes `{ product: "os:<release>", version: <raw line>, reason: <parser reason> }` in `unresolved`, and the raw skipped objects are passed to `runCheck(db, deps, osSkipped)` in place of `[]` (`:115`).
- `packages/cli/src/stack.ts`: `Stack` gains `os?: { release, packages }`. The CLI YAML reader reads the `os:` section (release plus `packages:` block list) instead of skipping it (`:76-79`). The writer renders it. `stack check`: for `debian <n>` or `alpine <n>`, send `runtimes: { debian|alpine: <n> }` and `os_packages: <lines joined by \n>` with the product dependencies (the `/v1/check` JSON body already takes them, `src/routes/check.ts:145-180`). For any other release, print `os: <release>: not sent, /v1/check reads debian and alpine only` and exit 3. `stack watch`: send `os` in the upload JSON (`packages/cli/src/api.ts` `uploadStack(id, items, os?)`).
VALIDATE: `npx vitest run --project api tests/watch/stack-os.tcs-140.test.ts && npx vitest run --project cli tests/cli/stack.tcs-140.test.ts`
SATISFIES: Scope 3 "the stack route passes the OS parser's `skipped` into `runCheck` and `unresolved`. The CLI sends the `os:` section, or exits 3 when it cannot."

### T5. ADP severity, and unscored advisories reach stack lists (item 4)
- `src/ingest/cvelist.ts` `severityOf(cna, adp)`: CNA first (today's order cvssV4_0, cvssV3_1, cvssV3_0). If the CNA has none, read `containers.adp[]` in record order, same metric order. `docsOf` passes `r.containers.adp`. Jenkins becomes critical 9.8. OpenSSL with only an `other` metric stays `unknown`.
- `src/queue/dependency-match.ts` line 185: for an advisory with `ecosystem === "product"` and `severity_label === "unknown"`, call `filterAccepts({ ...filter, min_severity: null }, a)` and set `unscored: true` on each item of the pair. Every other advisory keeps the full filter. The stored list filter is not changed.
VALIDATE: `npx vitest run --project api tests/check/product-severity.tcs-140.test.ts`
SATISFIES: Scope 4 "severity for product advisories reads ADP metrics (CISA-ADP, NVD) when the CNA gives none; a stack list lets `unknown` severity pass its minimum-severity filter, marked as unscored."

### T6. `stack detect` (item 5)
In `packages/cli/src/stack.ts`:
- `Probe` gains optional `productOf(text): string`. The `mysqld` probe answers `mariadb` when the text has `-MariaDB`, so `mysqld  Ver 10.11.6-MariaDB` gives `mariadb 10.11.6`.
- Regexes keep suffixes: OpenSSL `(\d+\.\d+\.\d+[a-z]?)` (1.1.1w), OpenSSH `OpenSSH_(\d+\.\d+(?:p\d+)?)` (9.6p1). Distro tails (`-1ubuntu3`, `-0ubuntu0.22.04.1`) stay out, as today.
- New product probes: `kubectl version --client` (`Client Version: v1.29.2` -> `kubernetes 1.29.2`; the ticket names kubectl, and the client is what runs on the box), `psql --version` (`psql (PostgreSQL) 16.2` -> `postgresql`, used only when the `postgres` probe found nothing).
- New OS probes: `cat /etc/os-release` (ID and VERSION_ID give the `os.release`), then `dpkg-query -W -f=${source:Package} ${Version}\n` on Debian/Ubuntu, `apk list --installed` on Alpine, `rpm -qa --qf %{NAME} %{VERSION}-%{RELEASE}\n` on others. The output lines go to `os.packages`. An rpm list is written as is; the server answers its lines as `unresolved` (it reads Debian and Alpine only).
- Every probe that cannot run or prints no version is listed on stdout: `not found: redis (redis-server --version), ...`. Exit stays 0 (detect writes a file; it judges nothing).
VALIDATE: `npx vitest run --project cli tests/cli/stack.tcs-140.test.ts tests/cli/stack.tcs-125.test.ts`
SATISFIES: Scope 5 "`stack detect` reports MariaDB as MariaDB, keeps version suffixes, and has the probes the ticket (#125) named; a probe that cannot run is listed, not silent."

### T7. YAML reader: line cap knob and linear trims (item 6)
- `migrations/0048_stack_hardening.sql`: `INSERT OR IGNORE INTO settings (key, value) VALUES ('watchlists.stack_max_line_chars', '1000');`. Additive only, no table, no index.
- `src/watchlists/stack.ts` `parseStackYaml(text, maxLine)`: before the split, refuse with `StackParseError("line N is over <maxLine> characters")` on the first line longer than `maxLine` (one `indexOf("\n")` walk, no regex). Replace `raw.replace(/\s+#.*$/, "").replace(/\s+$/, "")` with: cut at `indexOf(" #")` / `indexOf("\t#")`, then `trimEnd()`. The cap is a parameter; `FALLBACK_STACK_MAX_LINE_CHARS = 1000` is the code fallback, with a comment naming the row.
- `src/routes/watchlists-stack.ts`: read the row with `getSettingInt` in the same `Promise.all` as the ownership read (no new sequential await).
- `packages/cli/src/stack.ts`: the CLI reader uses the same `indexOf` + `trimEnd()` form (no regex). The CLI has no DB; it keeps no cap (it reads a local file the user wrote).
VALIDATE: `npx vitest run --project api tests/watch/stack-yaml.tcs-140.test.ts`
SATISFIES: Scope 6 "cap the line length of the stack YAML reader (about 1,000 characters, refuse longer) and replace the two regexes with `trimEnd()` and `indexOf(" #")`."

### T8. Rate limit on `GET /v1/products` (item 7)
- `src/routes/products.ts`: `products.use("*", rateLimit)` (the same middleware and the same per-IP budget row `feed.anon_rate_per_minute` as `/v1/events`, `src/routes/events.ts:14`).
VALIDATE: `npx vitest run --project api tests/routes/products.tcs-140.test.ts tests/routes/products.tcs-125.test.ts`
SATISFIES: Scope 7 "add the existing `rateLimit` to `GET /v1/products`."

### T9. Full suite and typecheck
VALIDATE: `npm run typecheck && npm test` (one at a time, in the foreground)
SATISFIES: Verification contract "A ticket is done when its acceptance tests fail before the change and pass after it."

## Reproduction
REPRO: `npx vitest run --project api tests/check/product-version.tcs-140.test.ts tests/check/product-rangeless.tcs-140.test.ts` (written first in EXECUTE; on the merge base, `POST /v1/check` with `{dependencies:[{ecosystem:"product",name:"nginx",version:"not-a-version"}]}` answers `checked:1, affected:[], skipped:[]`, and `matchAdvisory` on a product advisory with `affected: []` answers `{affected:false}` with no `skipped`)
OBSERVED: nginx `not-a-version` with 0 candidate advisories is `checked: 1, affected: [], skipped: []` (clean). The real CVE-2024-23897, CVE-2024-31449 and CVE-2024-24557 records normalize to `affected: []`, and a matching dependency gets `{affected:false}` with no skip and no delivery. The ticket author confirmed the `/v1/check` answer on production.
EXPECTED: `skipped` holds `{reason: "invalid_version"}` for nginx `not-a-version`. Redis 7.2.5 is affected by CVE-2024-31449 with `fixed_in` 7.2.6; Jenkins 2.441 is affected by CVE-2024-23897; a product advisory with no parseable range gives `skipped: check_advisory` and a delivery row with `may_affect: true`.
ROOT CAUSE: src/check/match/index.ts:116 (an empty `affected` list falls through to a clean `{affected:false}`), with the range loss at src/ingest/cvelist.ts:113 (`defaultStatus` ignored) and :115 (text range returns null), and the silent bad version at src/check/run.ts:101-118 (`invalid_version` comes only from `matchAdvisory`, which runs only per candidate).
BLAST RADIUS: `matchAdvisory` callers: `src/check/run.ts` (`POST /v1/check`, `POST /v1/watchlists/:id/stack`, `POST /v1/watchlists/:id/lockfile` through `runCheck`), `src/queue/dependency-match.ts` (the cron delivery pass for webhook and email lists), `isAffected` users. `resolveProducts` callers: `runCheck`, `stackUpload`, `enqueueDependencyMatches`. `docsOf` callers: the cvelist cron (`src/ingest/cvelist.ts`) and `src/routes/internal-import-product.ts`. `compareDotted` users: every product with comparator `dotted` (51 catalog rows). CodeGraph is not available on this box; this list comes from `grep -rn` on each symbol.

## Requirements coverage

| # | Ticket words | Task | File | Test |
|---|---|---|---|---|
| 1 | "`matchAdvisory` returns `skipped: "check_advisory"` for a product advisory whose `affected` is empty" | T1 | src/check/match/index.ts | tests/check/product-rangeless.tcs-140.test.ts |
| 2 | "the dependency-match pass delivers it as "may affect you"" | T1 | src/queue/dependency-match.ts | tests/check/product-rangeless.tcs-140.test.ts (delivery row `may_affect: true`) |
| 3 | "parse `defaultStatus` with `unaffected` entries" (CVE-2024-23897) | T2 | src/ingest/cvelist.ts | tests/check/product-rangeless.tcs-140.test.ts |
| 4 | "the `>=, <` text form, into real ranges" (CVE-2024-31449, CVE-2024-24557) | T2 | src/ingest/cvelist.ts | tests/check/product-rangeless.tcs-140.test.ts |
| 5 | "Re-derive ranges for the product advisories already stored (idempotent on `(source, source_id)`)" | T2 | src/ingest/cvelist.ts via internal-import-product | tests/check/product-rangeless.tcs-140.test.ts (re-import of a stored range-less row rewrites `affected`; a second import is `unchanged`) |
| 6 | "`resolveProducts` validates each version with the product's catalog comparator" | T3 | src/check/product.ts | tests/check/product-version.tcs-140.test.ts |
| 7 | "`invalid_version` ... whether or not a candidate advisory exists" on `/v1/check` | T3 | src/check/run.ts | tests/check/product-version.tcs-140.test.ts |
| 8 | "... the stack routes" | T3 | src/routes/watchlists-stack.ts | tests/check/product-version.tcs-140.test.ts (stack upload case) |
| 9 | "... the CLI (exit 3)" | T3 | packages/cli/src/stack.ts | tests/cli/stack.tcs-140.test.ts |
| 10 | "... and the MCP tool" | T3 | workers/mcp/src/tools.ts (no change) | tests/mcp/stack-version.tcs-140.test.ts |
| 11 | "pre-release, OpenSSL letter, OpenSSH `p`" per comparator | T3 | src/check/match/dotted.ts | tests/check/product-version.tcs-140.test.ts |
| 12 | "strip only documented distro and edition suffixes, stating the stripped form in the response" | T3 | src/check/product.ts | tests/check/product-version.tcs-140.test.ts (`version_input`) |
| 13 | "the stack route passes the OS parser's `skipped` into `runCheck` and `unresolved`" | T4 | src/routes/watchlists-stack.ts | tests/watch/stack-os.tcs-140.test.ts |
| 14 | "The CLI sends the `os:` section, or exits 3 when it cannot" | T4 | packages/cli/src/stack.ts, packages/cli/src/api.ts | tests/cli/stack.tcs-140.test.ts |
| 15 | "severity for product advisories reads ADP metrics (CISA-ADP, NVD) when the CNA gives none" | T5 | src/ingest/cvelist.ts | tests/check/product-severity.tcs-140.test.ts |
| 16 | "a stack list lets `unknown` severity pass its minimum-severity filter, marked as unscored" | T5 | src/queue/dependency-match.ts | tests/check/product-severity.tcs-140.test.ts |
| 17 | "`stack detect` reports MariaDB as MariaDB" | T6 | packages/cli/src/stack.ts | tests/cli/stack.tcs-140.test.ts |
| 18 | "keeps version suffixes" (1.1.1w, 9.6p1) | T6 | packages/cli/src/stack.ts | tests/cli/stack.tcs-140.test.ts |
| 19 | "has the probes ... `dpkg-query`, `rpm`, `apk`, `kubectl` and `psql`" | T6 | packages/cli/src/stack.ts | tests/cli/stack.tcs-140.test.ts |
| 20 | "a probe that cannot run is listed, not silent" | T6 | packages/cli/src/stack.ts | tests/cli/stack.tcs-140.test.ts |
| 21 | "cap the line length of the stack YAML reader (about 1,000 characters, refuse longer)" | T7 | src/watchlists/stack.ts, migrations/0048_stack_hardening.sql | tests/watch/stack-yaml.tcs-140.test.ts |
| 22 | "replace the two regexes with `trimEnd()` and `indexOf(" #")`" | T7 | src/watchlists/stack.ts | tests/watch/stack-yaml.tcs-140.test.ts (80,000-space line < 50 ms) |
| 23 | "add the existing `rateLimit` to `GET /v1/products`" | T8 | src/routes/products.ts | tests/routes/products.tcs-140.test.ts |
| 24 | NEGATIVE: "an item that Tocsin cannot judge is never reported as clean" (no more `checked:1, affected:[], skipped:[]` for a bad version) | T1, T3 | src/check/run.ts | tests/check/product-version.tcs-140.test.ts asserts `skipped` is non-empty |
| 25 | NEGATIVE: "`tocsin stack watch` reads only `unresolved` ... and exits 0" must stop | T3 | packages/cli/src/stack.ts | tests/cli/stack.tcs-140.test.ts (skipped-only answer is exit 3) |
| 26 | NEGATIVE: OS lines "report success without it" must stop | T4 | src/routes/watchlists-stack.ts, packages/cli/src/stack.ts | tests/watch/stack-os.tcs-140.test.ts, tests/cli/stack.tcs-140.test.ts |
| 27 | "After deploy: `POST https://tocsin.sh/v1/check` with nginx `not-a-version` returns a non-empty `skipped` or `unknown`" | T3 | src/check/run.ts | post-deploy probe (QA screens); not run in EXECUTE |

## Acceptance tests

All tests use the repo framework (Vitest with `@cloudflare/vitest-pool-workers`). Each test seeds its own rows with ids that carry `tcs140`. Each asserts only the fields this ticket owns.

- `tests/check/product-rangeless.tcs-140.test.ts` (project api)
  - `rangesOf` on the Jenkins entry gives `[1.606, 2.426.3)`, `[2.427, 2.440.1)`, `[2.441, 2.442)`.
  - `docsOf` on the 3 fixtures: redis ranges `{2.6, fixed 6.2.16}`, `{7.0.0, fixed 7.2.6}`, `{7.3.0, fixed 7.4.1}`; moby `{0, fixed 24.0.9}`, `{25.0.0, fixed 25.0.2}`; no "version text is not a version range" warning for these 3.
  - Match: jenkins 2.441 affected, 2.442 not, 2.426.3 not, 2.426.2 affected; redis 7.2.5 affected `fixed_in` 7.2.6, 7.2.6 not; moby 24.0.8 affected, 24.0.9 not, 25.0.1 affected.
  - Near misses that stay `null`: `"> 2.6, < 3"`, `"before 2.0"`, `">= 1, < 2, < 3"`, unaffected entry with `lessThanOrEqual`.
  - A product advisory with `affected: []` gives `skipped: "check_advisory"`; an `npm` advisory with `affected: []` keeps `{affected:false}` with no skip.
  - Through `POST /v1/check`: a seeded range-less product advisory puts `{reason: "check_advisory", advisory_ids: [<id>]}` in `skipped`.
  - Through `enqueueDependencyMatches`: a stack list with jenkins gets one `deliveries` row for a range-less advisory, `affected_json[0].may_affect === true`; a second pass writes no second row.
  - Re-derive: `POST /v1/internal/import-product` with a stored range-less Jenkins row and the fixture record rewrites `affected`; a second POST answers `unchanged`.
- `tests/check/product-version.tcs-140.test.ts` (api)
  - `POST /v1/check` nginx `not-a-version`, 0 candidate advisories: `skipped` holds `{reason:"invalid_version"}`, `affected` empty.
  - nginx `1.24.0-1ubuntu1`: `dependency.version === "1.24.0"` and `dependency.version_input === "1.24.0-1ubuntu1"` (in `affected` or in a `partial_coverage`/no-finding case, asserted on a seeded advisory that covers 1.24.0).
  - Each documented strip (`+ent`, `-ee`, `-ce`, `-MariaDB`, `-1~deb12u1`, `-r0`) gives its stripped form; `1.24.0-foo` and `latest` give `invalid_version`.
  - Order: `1.1.1w` after `1.1.1`; `9.6p1` valid and kept; `1.25.0rc1 < 1.25.0`; `1.25.0-rc1 < 1.25.0`; `1.25.0rc1 < 1.25.0rc2`; `1.25.0beta1 < 1.25.0rc1`.
  - `POST /v1/watchlists/:id/stack` with nginx `not-a-version`: `unresolved` holds `{product:"nginx", version:"not-a-version", reason:"invalid_version"}` and no dependency row is stored for it.
- `tests/check/product-severity.tcs-140.test.ts` (api)
  - `docsOf` on CVE-2024-23897: severity `{score: 9.8, label: "critical"}` (ADP). A record with only an ADP `other` metric stays `unknown`. A CNA score wins over an ADP score.
  - `enqueueDependencyMatches`: a stack list with `min_severity: "high"` gets a delivery for an `unknown` product advisory with `unscored: true`; the same list gets no delivery for a `low` advisory; an `npm` advisory with `unknown` severity is still dropped by `min_severity: high`.
- `tests/watch/stack-os.tcs-140.test.ts` (api): stack upload with `os: {release: "debian 12", packages: [2 good dpkg-query lines, 1 bad line]}` answers the bad line in `unresolved` with a reason and stores the 2 good packages.
- `tests/watch/stack-yaml.tcs-140.test.ts` (api)
  - `parseStackYaml` of a 1 MB body that is one 80,000-space line (plus a valid `items:` block) throws `StackParseError` in under 50 ms (`performance.now()` delta).
  - A 1,000-char line is read; a 1,001-char line is refused. The cap comes from the settings row: set the row to 50 and a 60-char line is refused through the route (400).
  - `product: nginx # note` and a tab before `#` still read as `nginx`; `version: "1.2#3"` keeps `1.2#3`.
- `tests/routes/products.tcs-140.test.ts` (api): with `feed.anon_rate_per_minute` set to 2, the third `GET /v1/products?q=ng` from one `CF-Connecting-IP` (`203.0.113.140`) answers 429 with `Retry-After`; another IP answers 200.
- `tests/cli/stack.tcs-140.test.ts` (cli)
  - `stack check` answer with a `skipped` `invalid_version` item: exit 3. `stack watch` answer with `unresolved: []` and a non-empty `skipped`: exit 3.
  - `stack check` with `os: {release: "debian 12"}` sends `runtimes.debian === "12"` and `os_packages`; with `os: {release: "rocky 9"}` sends nothing for it and exits 3; `stack watch` sends `os` in the upload body.
  - `stack detect`: `mysqld  Ver 10.11.6-MariaDB` gives `mariadb 10.11.6`; `OpenSSL 1.1.1w` gives `1.1.1w`; `OpenSSH_9.6p1` gives `9.6p1`; `kubectl` and `psql` fixtures give `kubernetes` and `postgresql`; an `/etc/os-release` of Debian 12 plus a `dpkg-query` fixture writes an `os:` section; an absent probe is listed on stdout.
  - The CLI YAML reader round-trips a stack with an `os:` section.
- `tests/mcp/stack-version.tcs-140.test.ts` (mcp): `stackCheck` with a route answer whose `skipped` holds `invalid_version` returns a human line that starts `Not clean` and lists the product.


## Verify (run, not edited)
- Suites at regression risk, run by name: `npx vitest run --project api tests/check/product.tcs-124.test.ts tests/check/appliance-check.tcs-128.test.ts tests/check/appliance-versions.tcs-128.test.ts tests/watch/stack.tcs-125.test.ts tests/watch/stack-backfill.tcs-129.test.ts tests/watch/dependency-match.tcs-37.test.ts tests/routes/check.tcs-9.test.ts tests/routes/internal-import-product.tcs-129.test.ts tests/routes/products.tcs-125.test.ts tests/worker/migrations.tcs-1.test.ts`
- `npx vitest run --project mcp tests/mcp/stack-check.tcs-125.test.ts`
- `npm run typecheck`
- `npm test`
- `npx vitest run --project api tests/worker/migrations.tcs-1.test.ts`

## QA screens
No browser screen. API checks after deploy:
- `curl -s -X POST https://tocsin.sh/v1/check -H 'content-type: application/json' -d '{"dependencies":[{"ecosystem":"product","name":"nginx","version":"not-a-version"}]}'` answers a `skipped` entry with `reason: "invalid_version"`.
- Same with version `1.24.0-1ubuntu1`: `dependency.version_input` is `1.24.0-1ubuntu1`, `dependency.version` is `1.24.0`.
- After the `backfill-product` re-run: `POST /v1/check` with `{"ecosystem":"product","name":"jenkins","version":"2.441"}` lists CVE-2024-23897 in `affected`.
- `GET https://tocsin.sh/v1/products?q=ng` still answers 200 with `ETag`.

## Iron laws, how they apply
- Additive-only schema: 0048 only inserts one settings row with `INSERT OR IGNORE`. No table, column, index or RLS case (D1, not Supabase).
- Indexes and EXPLAIN: no new query and no new table. Every read is an existing one (`PRODUCT_ALIAS_SQL` on the alias PK, `getSettingInt` on the settings PK).
- Retention: no new growing table. `deliveries` rows from T1/T5 fall under the existing deliveries retention (`src/cron/deliveries-retention.ts`).
- DB-driven knobs: the new line cap is the row `watchlists.stack_max_line_chars` with a named fallback. The rate limit reuses `feed.anon_rate_per_minute`. The suffix strip list and the pre-release tags are version grammar (code), the same as the comparator map (`src/check/match/index.ts:24`, "This maps a name to code, not to a business value").
- Idempotent ingest on `(source, source_id)`: T2 reuses `upsertAdvisory`. Exactly-once delivery on `(watchlist_id, advisory_id)`: T1/T5 reuse the INSERT OR IGNORE path.
- Dedup before spend: no metered call. The re-derive reads public GitHub data in a GitHub Action, as the existing backfill does.
- Deterministic before LLM, published text is a sourced fact: no LLM. "May affect" items carry the advisory's own action text and link.
- Sortable headers, list-over-cards, drill-down, De-AI wrapper: no UI and no LLM call in this ticket.
- Performance: `/v1/check` keeps one D1 batch plus the one alias read. The stack route adds one settings read in the same `Promise.all` as the ownership read (1 extra statement, parallel). `GET /v1/products` adds the KV counter and the memo-less settings read of the existing middleware (2 reads in parallel, as `/v1/events`). The dependency-match pass reads nothing new.
- Build discipline rules that bite: D1/D63 (each new test is run red on the base first, for the REPRO); D2 (route-level cases through `POST /v1/check`, the stack route, the cron pass and the CLI `main`); D11 (an unparseable version is never mapped to clean); D56 (assert owned fields only, no whole-payload `toEqual` on `/v1/check`); D60 (fixed fixtures, no live fetch, fixed IPs from RFC 5737); D64 (IPs `203.0.113.x`, keys with `fixture`); D65 (one other-ticket test changed, listed above, with a `TEST-CHANGE:` line); D67 (`Closes #140` only if the post-deploy probe and re-derive run are not owed; they are owed, so the PR body uses `Refs #140` with one line per owed step); D69 (the line cap is a knob row).

## Changed symbols
- function `rangesOf`: new optional `defaultStatus` argument; reads the text range form and the unaffected complement.
- function `docsOf`: passes `defaultStatus` and the ADP container on. callers: left alone: `src/routes/internal-import-product.ts` and the cron call it with the same arguments.
- function `severityOf`: new ADP argument, CNA first.
- function `matchAdvisory`: new skip `check_advisory` for a product advisory with no range.
- format `SkipReason`: adds `check_advisory`.
- function `compareDotted` / `parseDotted`: pre-release tags sort before the release.
- function `resolveProducts`: returns `invalid` too, and may set `version` (stripped) plus `version_input`. callers: `enqueueDependencyMatches` reads only `deps[].comparator`; left alone: it does not read `invalid`.
- function `runCheck`: pushes `invalid_version` skips for invalid product versions.
- format `AffectedItem`: optional `may_affect`, `unscored`.
- format `Dependency` (product): optional `version_input`.
- function `enqueueDependencyMatches`: delivers `check_advisory` pairs as `may_affect`; `unknown` product severity passes `min_severity` as `unscored`.
- function `parseStackYaml` (server): new `maxLine` argument, no regex.
- route `POST /v1/watchlists/:id/stack`: `unresolved` gets OS skipped lines and invalid versions with `reason`.
- route `GET /v1/products`: rate limited.
- verb `tocsin stack detect`: MariaDB, suffixes, 5 new probes, not-found list, `os:` section.
- verb `tocsin stack check`: sends `os_packages` or exits 3.
- verb `tocsin stack watch`: sends `os`; exit 3 on `skipped` too.
- format `tocsin.stack.yml` (CLI reader and writer): `os:` section read and written.
- function `Api.uploadStack`: optional `os` argument.

## ASSUMPTIONS
- "may affect you" delivery: assumed a flag `may_affect: true` on the affected item of the delivery (webhook payload and `affected_json`). Other reading: a separate delivery kind or status; that needs a schema change, so it was not picked.
- "marked as unscored": assumed a flag `unscored: true` on the delivered item. The advisory's own `severity.label` stays `unknown`.
- "a stack list lets `unknown` severity pass": assumed the test is "the advisory is a product advisory" (only stack uploads store product dependencies). Other reading: a flag on the list; that needs a column or a source read per pass.
- Item 2 on `/v1/check`: invalid versions go to `skipped` with reason `invalid_version` (the `/v1/check` answer has no `unknown` array; `skipped` is where `unknown_product` already goes). On the stack route they go to `unresolved` with `reason`. Unknown-product entries in `unresolved` keep their current `{product, version}` shape, so existing clients and tests see no change.
- Stripped form: assumed the field `version_input` on the product `dependency` object, present only when a strip happened. Other reading: a top-level `normalized[]` list.
- Strip only for comparator `dotted`. Appliance comparators keep their own rules (`-h1` on PAN-OS is a real hotfix version, not a distro tail).
- A distro-patched version (`1.24.0-1ubuntu1`) is matched as its upstream version. This can report an advisory that the distro already backported. That is a false positive, never a silent clean, which is the rollout rule.
- Pre-release tags are `rc`, `alpha`, `beta`, `pre`. A bare letter (`a`, `b`, `w`, `p`) stays a post-release suffix, because OpenSSL `1.1.1a` and OpenSSH `9.6p1` come after their release.
- Stored stack rows with an invalid version (written before this fix) are not rewritten; the next upload of that list puts them in `unresolved`. Other reading: a sweep over stored rows; not asked for.
- Re-derive of stored ranges: a run of the existing `backfill-product` workflow after deploy, not new code. If the backfill row has no `done_at` yet, the rerun resumes after `last_id`, and older rows are re-derived only by a run after it completes. T1 keeps every stored range-less row non-clean in the meantime.
- Rate limit: the ticket says "the existing `rateLimit`", so `/v1/products` shares the per-IP feed budget (`feed.anon_rate_per_minute`) with `/v1/events`. Other reading: a new scope with its own settings row.
- `stack detect` keeps exit 0 when probes are not found (it writes a file and lists them). `stack check`/`watch` are where exit 3 applies.
- `kubectl version --client` reads the client version. The server version needs cluster access, which a probe on a host often does not have.

```pr-body-requires
Refs #140 <- D67: the re-derive run and the post-deploy probe are owed
backfill-product <- T2 post-deploy re-derive step
TEST-CHANGE: <- Tests that must change (tests/cli/stack.tcs-125.test.ts)
## ASSUMPTIONS <- plan ASSUMPTIONS section
```

## Failure modes
- Decision rule: four rules. (1) Range parse: `">= 7.0.0, < 7.2.6"`, `" < 24.0.9"`, `"<= 3.1"`, `"= 2.0"` parse; `"> 2.6, < 3"`, `"before 2.0"`, `">= 1, < 2, < 3"`, `"2.x"` do not (source: CVE-2024-31449 and CVE-2024-24557 live; near misses source: assumed). (2) `defaultStatus: affected` complement: the Jenkins record gives 3 gaps; an unaffected `lessThanOrEqual` entry or an unreadable bound gives `null`; `defaultStatus: unaffected` with only unaffected entries gives `[]` and so `check_advisory` (source: CVE-2024-23897 live; others assumed). (3) Version validity: `1.25.3`, `1.1.1w`, `9.6p1`, `1.25.0rc1`, `1.25.0-rc1` valid; `1.24.0-1ubuntu1`, `1.24.0+ent`, `10.11.6-MariaDB` valid after a strip; `not-a-version`, `latest`, `1.24.0-foo`, `` invalid (source: ticket text and production probe; others assumed). (4) Unscored pass: product + `unknown` passes `min_severity`; product + `low` does not; `npm` + `unknown` does not (source: assumed). Test: tests/check/product-rangeless.tcs-140.test.ts, tests/check/product-version.tcs-140.test.ts, tests/check/product-severity.tcs-140.test.ts assert every case.
- Exit paths: `/v1/check` and the stack route answer 200 with the item in `skipped`/`unresolved` (no write for an invalid item); the stack route answers 400 on a line over the cap (no write; the batch never runs); `GET /v1/products` answers 429 past the per-IP budget (KV counter only); the CLI exits 3 on any skipped, unresolved or unsent `os:` section, 2 on a usage error, 0 only when clean. The dependency-match pass writes `deliveries` rows only through the unchanged CAS batch. Test: tests/watch/stack-yaml.tcs-140.test.ts (400, no row), tests/routes/products.tcs-140.test.ts (429), tests/cli/stack.tcs-140.test.ts (exit codes).
- Writer/reader round-trip: `tocsin.stack.yml` with an `os:` section is written by the CLI `renderStackYaml` and read by the CLI `parseStackYaml` and the server `parseStackYaml`; `affected_json` items with `may_affect`/`unscored` are written by the dependency-match pass and read by `payloadOf` (webhook) and the mail pass. Test: tests/cli/stack.tcs-140.test.ts (CLI write then CLI read, then the same text through the server reader in tests/watch/stack-os.tcs-140.test.ts), tests/check/product-rangeless.tcs-140.test.ts (the delivery row parses and carries `may_affect`).
- Alert or freeze blast radius: no new alert or freeze. New `deliveries` rows on the first pass after deploy are bounded by the pass window (`webhooks.dependency_scan_rows`) and the age rule (`webhooks.max_event_age_days`): a re-derived old advisory is written as `skipped`, not sent. Test: tests/check/product-rangeless.tcs-140.test.ts asserts an aged range-less advisory gets status `skipped`.
- Defaults in prod: `watchlists.stack_max_line_chars` = 1000, seeded by 0048; the ticket asks for "about 1,000", and the longest real line in a stack file is a dpkg package line, well under 200. Test: tests/watch/stack-yaml.tcs-140.test.ts (1,000 read, 1,001 refused).
- Status evidence: the CLI line "No known advisory affects the N checked products" prints only when `skipped`, `unresolved` and `affected` are all empty and no `os:` section was left unsent; the MCP "No known advisory" line only when `skipped` is empty. Test: tests/cli/stack.tcs-140.test.ts and tests/mcp/stack-version.tcs-140.test.ts assert the clean line is absent in each non-clean case.

## System invariants
(a) Cross-run state: no new store. Deliveries dedup stays on the `deliveries` PK `(watchlist_id, advisory_id)` with INSERT OR IGNORE. Advisory identity stays `advisory_sources` PK `(source, source_id)`. The line cap is one settings row (an operator knob).
(b) Side effects: the only external side effect is webhook and email delivery, through the unchanged path: the row commits before the queue send, a lost send leaves it pending for the sweep. A `may_affect` or `unscored` item rides that same path. Not-configured: a list with no delivery mode gets no row, as today.
(c) Adversarial negatives for the matchers that gate a client-visible alert: an `npm`/`PyPI` advisory with `affected: []` must NOT become `check_advisory`; an `npm` advisory with `unknown` severity must NOT pass `min_severity: high`; a version `1.24.0-foo`, `latest`, `1.2.3.beta` must NOT be stripped to a valid version; `"> 2.6, < 3"` and `"before 2.0"` must NOT parse into a range; `1.1.1a` must NOT sort before `1.1.1`; an unaffected entry with `lessThanOrEqual` must NOT produce a range. All are cases in the acceptance tests above.
(d) Neighbors: the dependency-match cron pass (same lane cursor, no new read; more pairs may now produce rows, bounded by `webhooks.dependency_scan_rows`); the cvelist cron (same `max_writes_per_tick` cap; records that now parse may rewrite their doc once, as a normal update); the `backfill-product` workflow (its `concurrency` group serializes runs); the feed rate budget shared with `/v1/events` (per IP, per minute); the TCS-139 mail pass reads `affected_json` items and prints their action text, and new optional fields do not change its parse.

## Design collisions
Base for this section: main 09ad82397aa6 (TCS-138, PR #142, per-product history coverage).
- `resolveProducts`: combine — TCS-138 made the return `{ deps, unknown, history }` and reads `history_complete`/`coverage_since` in `PRODUCT_ALIAS_SQL`; TCS-140 adds `invalid` beside them, so the return is `{ deps, unknown, invalid, history }` and the SQL stays as main has it. A dep with an invalid version goes to `invalid` only (not to `deps`) and adds no `history` entry; a stripped dep is pushed to `deps` with `version_input` and its `history` entry is added as on main.
- `runCheck`: combine — keep main's `products.history` in `coverageFor` and the `gapKey` partial map; push the `invalid_version` skips from `products.invalid` before the candidate read, and because invalid deps are not in `checkedDeps` they never also get a `partial_coverage` skip. A `check_advisory` skip adds to `skippedIds`, so main's `partial_coverage` rule (`!hit && skippedIds.size === 0`) does not double-report it; acceptance tests that expect a clean product answer must seed `product_catalog.history_complete = 1` (migration 0046) for that product.
- `Dependency`: combine — main only names the type in the new `resolveProducts` signature; TCS-140 adds the optional `version_input` field, and `gapKey` reads `dep.name` (the catalog id), which the strip does not change.
- `GET /v1/products`: combine — TCS-138 did not change `src/routes/products.ts` (text match in its plan and docs only); T8 adds `rateLimit` to the file as it is on main.
- `tocsin stack detect`: combine — TCS-138 did not change `packages/cli/src/stack.ts`; T6 applies unchanged on top of main.
- `tocsin stack check`: combine — TCS-138 changed only the shared coverage line in `packages/cli/src/check.ts` (per-product `product <id>` entries) and kept exit 3 on any skip; T4's `os_packages` send and exit 3 rule sit on that, and the CLI then prints debian/alpine coverage entries next to the per-product ones.
- `tocsin stack watch`: combine — the stack upload route now gets main's `partial_coverage` skips for products with no imported history, so T3's "exit 3 when `unresolved` OR `skipped` is non-empty" also exits 3 for those products until their history import runs; that is the never-clean rule both tickets want.
- `tocsin.stack.yml`: combine — TCS-138 changed neither the CLI nor the server stack YAML reader; T4 (`os:` section) and T7 (line cap, no regex) apply unchanged.

## Design collision check (BH-5791)

Checked 19 listed and 0 derived symbols against main 8c5903fe3832..09ad82397aa6 and 0 open PRs.
- `resolveProducts` (function, listed): main 09ad82397aa6, body or signature changed. Resolution: combine.
- `runCheck` (function, listed): main 09ad82397aa6, body or signature changed. Resolution: combine.
- `Dependency` (function, listed): main 09ad82397aa6, (text match). Resolution: combine.
- `GET /v1/products` (function, listed): main 09ad82397aa6, (text match). Resolution: combine.
- `tocsin stack detect` (function, listed): main 09ad82397aa6, (text match). Resolution: combine.
- `tocsin stack check` (function, listed): main 09ad82397aa6, (text match). Resolution: combine.
- `tocsin stack watch` (function, listed): main 09ad82397aa6, (text match). Resolution: combine.
- `tocsin.stack.yml` (function, listed): main 09ad82397aa6, (text match). Resolution: combine.

## Size
FILES: 13
LINES: 480
DIFF_KB: 95

KIND: bug
SIZE: L
