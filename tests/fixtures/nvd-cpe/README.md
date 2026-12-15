# nvd-cpe fixtures (TCS-129)

Feed: NVD CVE API 2.0, `https://services.nvd.nist.gov/rest/json/cves/2.0`.
The ingester reads it by window: `?lastModStartDate=<cursor>&lastModEndDate=<end>&resultsPerPage=<n>&startIndex=<i>`.
Format: JSON `{resultsPerPage, startIndex, totalResults, format, version, timestamp, vulnerabilities[]}`.
Each `vulnerabilities[].cve` has `id`, `published`, `lastModified`, `descriptions[]`, `metrics`,
`references[]` and `configurations[].nodes[].cpeMatch[]` with `vulnerable`, `criteria`
(`cpe:2.3:<part>:<vendor>:<product>:<version>:...`) and the optional bounds
`versionStartIncluding`, `versionStartExcluding`, `versionEndIncluding`, `versionEndExcluding`
(https://nvd.nist.gov/developers/vulnerabilities).

These files are NOT recorded responses. The TCS-129 EXECUTE session had no egress:
the build proxy answered `CONNECT 403` to `services.nvd.nist.gov`, `cveawg.mitre.org`,
`api.github.com` and `raw.githubusercontent.com` on 2026-12-15 (13:38Z). The files are
written by hand in the 2.0 response shape, like `tests/fixtures/nvd/`.

- `cve-2021-23017.json`: the real CVE-2021-23017 (nginx resolver). The f5:nginx bounds
  `versionStartIncluding 0.6.18` and `versionEndExcluding 1.20.1` are the bounds NVD
  publishes for it (the fix shipped in nginx 1.20.1 and 1.21.0). The other entries
  (nginx_plus, a netapp product, a `vulnerable: false` linux kernel) are reduced copies of
  the kind of entries the real record carries. Matcher ids are fixture ids.
- `window.json`: one window page with 4 fixture CVEs (`CVE-2026-9100x`, not real CVEs):
  1. redis: start-incl + end-excl, end-incl only, and one exact version;
  2. only a product outside the catalog (onlyoffice);
  3. openssl with `*` and no bound, openssh with `versionStartExcluding`;
  4. haproxy (vulnerable) running on a fortios platform CPE (`vulnerable: false`).

Real URLs for the history backfill (scripts/backfill/cvelist-import.mjs):
- release list: https://github.com/CVEProject/cvelistV5/releases
- bulk zip: `https://github.com/CVEProject/cvelistV5/releases/download/cve_<YYYY-MM-DD>_at_midnight/<YYYY-MM-DD>_all_CVEs_at_midnight.zip`
  (the asset name pattern of the daily midnight release; it holds one inner `cves.zip`
  with one CVE JSON 5 file per CVE). Not fetched from this box (no egress).
