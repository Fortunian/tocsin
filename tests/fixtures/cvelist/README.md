# cvelist fixtures (TCS-124)

Feed: the official CVE List repository, `CVEProject/cvelistV5`, read through
the GitHub commits API and raw file URLs (plan ASSUMPTIONS A1):

- commit list: `https://api.github.com/repos/CVEProject/cvelistV5/commits?since=<iso>&per_page=100`
- one commit and its changed files: `https://api.github.com/repos/CVEProject/cvelistV5/commits/<sha>?per_page=300&page=<n>`
- one CVE 5 record at a commit: `https://raw.githubusercontent.com/CVEProject/cvelistV5/<sha>/cves/<year>/<n>xxx/<CVE>.json`
- one CVE record on main (the seed ids): `https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/<year>/<n>xxx/<CVE>.json`

Format: JSON. A commit list is a JSON array, newest commit first. A commit
holds `files[]` with `filename` and `status` (`added`, `modified`, `removed`).
A record is CVE JSON 5 (`dataVersion` 5.1 or 5.2): `cveMetadata` and
`containers.cna.affected[]` with `vendor`, `product`, `cpes`, `versions[]`.
One upstream run is one commit, for example `bf7bc25ffe`
("11 changes (7 new | 4 updated)").

## How these files were recorded

The TCS-124 PLAN sessions fetched these files live on 2026-12-15 and left
them on the build box (`/tmp/tcs124probe`, `/tmp/tcs124dl`). The EXECUTE
session had no egress (the build proxy answered 403 to
`CONNECT api.github.com:443` and `CONNECT raw.githubusercontent.com:443`), so
it copied the saved downloads into this folder. No byte of a record was
written by hand, except in the one `derived-` file below.

| File | Source URL | Fetched (UTC) | Change |
|---|---|---|---|
| `commits-page.json` | https://api.github.com/repos/CVEProject/cvelistV5/commits?since=2026-12-15T02:00:00Z&per_page=5 | 2026-12-15T03:32Z | the first 3 of 5 commits (sha256 of the full answer `319e338a07f4bb2d…`) |
| `commit-bf7bc25ffe.json` | https://api.github.com/repos/CVEProject/cvelistV5/commits/bf7bc25ffefd10642d984e15149cd175e4a5f6d8 | 2026-12-15T03:32Z | the `patch` text of each file removed; 13 files, 11 CVE records plus `cves/delta.json` and `cves/deltaLog.json` (sha256 of the full answer `bc8c310c9dce633c…`) |
| `CVE-2024-7347.json` | https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/2024/7xxx/CVE-2024-7347.json | 2026-12-15T02:55Z | none (sha256 `9c655729b340f926…`) |
| `CVE-2021-23017.json` | https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/2021/23xxx/CVE-2021-23017.json | 2026-12-15T02:55Z | none (sha256 `6e40ef8893cfd058…`) |
| `CVE-2026-152084.json` | https://github.com/CVEProject/cvelistV5/releases/download/cve_2026-12-15_0200Z/2026-12-15_delta_CVEs_at_0200Z.zip | 2026-12-15T02:54Z | none: `deltaCves/CVE-2026-152084.json` of the zip (zip sha256 `afadaf1844db7ba5…`) |
| `CVE-2026-79062.json` | the same zip | 2026-12-15T02:54Z | none: `deltaCves/CVE-2026-79062.json` |
| `derived-CVE-2024-7347-plus-openssl.json` | built from `CVE-2024-7347.json` | 2026-12-15 | DERIVED, see below |

## What each record tests

- `CVE-2024-7347.json`: nginx. Two CNA entries: `F5` / `NGINX Open Source`
  (a catalog product through the pair alias `f5|nginx open source`) and
  `F5` / `NGINX Plus` (not in the catalog). The nginx entry is real CVE 5
  range syntax: `version` 1.5.13, `lessThan` `*`, and `changes[]` at 1.26.2
  and 1.27.1 with status `unaffected`.
- `CVE-2021-23017.json`: free-text versions. Vendor `n/a`, product
  `Nginx Web Server, Nginx Plus`, and one `version` that is a sentence
  ("Nginx Web Server versions 0.6.18 thru 1.20.0 before 1.20.1, …"). Migration
  0039 maps this exact pair to `f5:nginx`, so the record is stored as "check
  the advisory" with a warning, never dropped.
- `CVE-2026-152084.json`: a product outside the catalog (`ONLYOFFICE` /
  `Document Server`, `lessThan` 10.0.0). It makes no row.
- `CVE-2026-79062.json`: products outside the catalog (`MediaTek` /
  `MT7613`, …) with date bounds (`lessThan` `2026-12-07`, `versionType`
  `custom`). It makes no row.
- `derived-CVE-2024-7347-plus-openssl.json`: DERIVED. No real record found in
  the saved downloads names 2 catalog products. This file is
  `CVE-2024-7347.json` with one more entry appended to
  `containers.cna.affected`: vendor `OpenSSL`, product `OpenSSL`, versions
  `3.3.0` lessThan `3.3.2` and `3.2.0` lessThan `3.2.3`. Those strings are the
  first 2 version entries of the real record CVE-2024-5535, as the PLAN
  session printed them from
  https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/2024/5xxx/CVE-2024-5535.json.
  So the file has 2 catalog products (nginx, OpenSSL) and 1 product outside
  the catalog (NGINX Plus).

## catalog/: one real record per catalog product

The TCS-124 repair round fetched these records on 2026-12-15 from
`https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/<year>/<n>xxx/<CVE>.json`
and saved them unchanged. Each one gives the CNA pair alias of one catalog
product in migration 0039, and its id is in the `seed_cve_ids` of the
cvelist source row. The catalog id was checked against a CPE in a fetched
record: the CVE 5 record's own `cpes` (CNA or CISA ADP container), or the
NVD CVE API 2.0 answer (`https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=<CVE>`)
for the CVE named. `f5:nginx` is in the NVD answer for CVE-2021-23017.
`tests/ingest/product-catalog.tcs-124.test.ts` resolves each record through
the seeded aliases and asserts one doc for its product.

| File | CNA vendor | CNA product | Catalog id | CPE checked in |
|---|---|---|---|---|
| `catalog/CVE-2023-2727.json` | `Kubernetes` | `Kubernetes` | `kubernetes:kubernetes` | NVD |
| `catalog/CVE-2023-46118.json` | `rabbitmq` | `rabbitmq-server` | `vmware:rabbitmq` | NVD |
| `catalog/CVE-2023-52969.json` | `MariaDB` | `MariaDB` | `mariadb:mariadb` | NVD CVE-2022-27376 |
| `catalog/CVE-2023-7028.json` | `GitLab` | `GitLab` | `gitlab:gitlab` | CNA cpes |
| `catalog/CVE-2024-10979.json` | `n/a` | `PostgreSQL` | `postgresql:postgresql` | ADP cpes |
| `catalog/CVE-2024-1351.json` | `MongoDB Inc` | `MongoDB Server` | `mongodb:mongodb` | ADP cpes |
| `catalog/CVE-2024-2048.json` | `HashiCorp` | `Vault` | `hashicorp:vault` | ADP cpes |
| `catalog/CVE-2024-21096.json` | `Oracle Corporation` | `MySQL Server` | `oracle:mysql` | NVD (the CNA cpes say oracle:mysql_server) |
| `catalog/CVE-2024-23450.json` | `Elastic` | `Elasticsearch` | `elastic:elasticsearch` | NVD |
| `catalog/CVE-2024-23897.json` | `Jenkins Project` | `Jenkins` | `jenkins:jenkins` | ADP cpes |
| `catalog/CVE-2024-24557.json` | `moby` | `moby` | `mobyproject:moby` | NVD |
| `catalog/CVE-2024-27309.json` | `Apache Software Foundation` | `Apache Kafka` | `apache:kafka` | ADP cpes |
| `catalog/CVE-2024-31449.json` | `redis` | `redis` | `redis:redis` | ADP cpes |
| `catalog/CVE-2024-38476.json` | `Apache Software Foundation` | `Apache HTTP Server` | `apache:http_server` | NVD |
| `catalog/CVE-2024-40635.json` | `containerd` | `containerd` | `linuxfoundation:containerd` | NVD |
| `catalog/CVE-2024-5535.json` | `OpenSSL` | `OpenSSL` | `openssl:openssl` | ADP cpes |
| `catalog/CVE-2024-9264.json` | `Grafana` | `Grafana` | `grafana:grafana` | ADP cpes |
| `catalog/CVE-2025-11230.json` | `HAProxy Technologies` | `HAProxy Community Edition` | `haproxy:haproxy` | ADP cpes of CVE-2024-45506 |
| `catalog/CVE-2025-32728.json` | `OpenBSD` | `OpenSSH` | `openbsd:openssh` | ADP cpes of CVE-2024-39894 |

## Not recorded

- `commit-bf7bc25ffe.json` lists real 2026 records that are not in this
  folder. The ingester test answers the commit's file list with the paths of
  the records above (tests/ingest/cvelist-fake.tcs-124.ts). The commit fixture
  itself proves the `files[]` shape and the path filter.

The contract test `tests/contract/cvelist.contract.tcs-124.test.ts` (off the
PR path, `TOCSIN_CONTRACT=1`) checks these shapes against the live feed.
