# nvd-cpe fixtures (TCS-129)

Shape: NVD CVE API 2.0, as documented at https://nvd.nist.gov/developers/vulnerabilities.

- Window query URL: `https://services.nvd.nist.gov/rest/json/cves/2.0?lastModStartDate=<ISO>&lastModEndDate=<ISO>&resultsPerPage=<n>&startIndex=<n>`.
- Single CVE URL: `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=CVE-2021-23017`.
- History bulk file (CVE List v5): the "all_CVEs_at_midnight" zip asset of the daily release at
  https://github.com/CVEProject/cvelistV5/releases (for example
  `https://github.com/CVEProject/cvelistV5/releases/download/cve_2026-12-15_0000Z/2026-12-15_all_CVEs_at_midnight.zip.zip`).

These files are NOT recorded responses. On 2026-12-15 (14:53Z) the build box egress proxy
refused `services.nvd.nist.gov`, `raw.githubusercontent.com` and `api.github.com`
(CONNECT 403), the same refusal recorded in `tests/fixtures/nvd/SOURCES.md` on 2026-10-22.
The files were written by hand in the 2.0 response shape.

- `cve-2021-23017.json`: the real CVE id and the real NVD CPE criteria for f5:nginx
  (`versionStartIncluding` 0.6.18, `versionEndExcluding` 1.20.1, exact 1.21.0), plus
  `f5:nginx_plus` (a prefix neighbour that must not match `f5:nginx`), an Oracle product
  outside the catalog and a `vulnerable: false` platform CPE. The matchCriteriaId values are fixture values.
- `window.json`: a window answer with fixture ids `CVE-2026-9100x`: one Redis CVE with two
  ranges, one product outside the catalog (`0xjacky:nginx_ui`) and one `Rejected` CVE.
