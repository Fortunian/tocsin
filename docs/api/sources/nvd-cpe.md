# Source: nvd-cpe

The `nvd-cpe` source reads the NVD CVE API 2.0 (`services.nvd.nist.gov/rest/json/cves/2.0`) by `lastModStartDate` / `lastModEndDate` window, from the stored cursor up to now.
It keeps only CVEs whose CPE match criteria name an enabled `product_catalog` row (`cpe:2.3:a:<vendor>:<product>:...` resolves to `<vendor>:<product>`).
Each CVE and product becomes one advisory row with ecosystem `product`, source id `<CVE>|<vendor:product>`, and the CPE version bounds (`versionStartIncluding`, `versionEndExcluding`, and the rest) as ranges.
When the CVE List record of the same CVE and product already exists, the NVD ranges join that row (sources `cvelist` and `nvd-cpe`). A CVE List record with only version text gets the NVD ranges instead of "check the advisory".
A run stops at `config_json.max_writes_per_tick` writes and keeps the cursor at the last written CVE. An NVD error keeps the cursor; the next run tries again.
`NVD_API_KEY` (optional secret) raises the request cap per run (`max_requests_with_key`, else `max_requests_without_key`).
