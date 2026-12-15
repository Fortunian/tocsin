# cvelist fixtures (TCS-124)

Feed: `cves/delta.json` of the official CVE List repository `CVEProject/cvelistV5`,
`https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/delta.json`.
Format: JSON `{fetchTime, numberOfChanges, new[], updated[], error[]}`. Each change
is `{cveId, cveOrgLink, githubLink, dateUpdated}`; `githubLink` is the raw URL of
one CVE JSON 5 record (`containers.cna.affected[]` with `vendor`, `product`, `versions[]`).

All files were fetched live by the TCS-124 PLAN sessions on 2026-12-15. The
EXECUTE sessions have no egress (the build proxy answers 403 to
raw.githubusercontent.com), so they copied the saved downloads unchanged.

| File | Source | sha256 (prefix) |
|---|---|---|
| `delta.json` | the delta URL above, fetched 2026-12-15T03:32Z (`fetchTime` 03:26:44.333Z) | `a02317d413530efc` |
| `CVE-2024-7347.json` | raw `main/cves/2024/7xxx/CVE-2024-7347.json` | `9c655729b340f926` |
| `CVE-2021-23017.json` | raw `main/cves/2021/23xxx/CVE-2021-23017.json` | `6e40ef8893cfd058` |
| `CVE-2024-23897.json` | raw `main/cves/2024/23xxx/CVE-2024-23897.json`, fetched by the TCS-140 PLAN session (dateUpdated 2025-10-21T23:05:25.971Z) | `a98bd5ea5ffe4cf8` |
| `CVE-2024-24557.json` | raw `main/cves/2024/24xxx/CVE-2024-24557.json`, fetched by the TCS-140 PLAN session (dateUpdated 2025-05-15T15:27:27.082Z) | `672a46b8b98e76ab` |
| `CVE-2024-31449.json` | raw `main/cves/2024/31xxx/CVE-2024-31449.json`, fetched by the TCS-140 PLAN session (dateUpdated 2026-11-03T23:57:36.621Z) | `5ad6c913d8b471c4` |
| `CVE-2026-152084.json` | release `cve_2026-12-15_0200Z`, delta zip `deltaCves/` | `13ff29d030a390e8` |
| `derived-CVE-2024-7347-plus-openssl.json` | DERIVED (see below) | `a899cbde54cc4f3b` |
| `CVE-2023-38545.json` | raw `main/cves/2023/38xxx/CVE-2023-38545.json`, fetched by the TCS-144 PLAN session (dateUpdated 2026-10-14T23:35:01.977Z) | `84bb571d9adc23bb` |
| `CVE-2023-2650.json` | raw `main/cves/2023/2xxx/CVE-2023-2650.json`, fetched by the TCS-144 PLAN session (dateUpdated 2026-10-14T20:28:44.585Z) | `2e46e0ca7e760e6f` |
| `CVE-2025-24813.json` | raw `main/cves/2025/24xxx/CVE-2025-24813.json`, fetched by the TCS-144 PLAN session (dateUpdated 2025-10-29T11:49:44.413Z) | `99343fb96dd8b468` |
| `CVE-2024-56337.json` | raw `main/cves/2024/56xxx/CVE-2024-56337.json`, fetched by the TCS-144 PLAN session (dateUpdated 2025-11-04T15:59:21.843Z) | `574070e7d522746b` |

- `CVE-2024-7347.json`: catalog product nginx (`F5` / `NGINX Open Source`) plus `F5` / `NGINX Plus` (outside the catalog).
- `CVE-2021-23017.json`: free-text version (vendor `n/a`, product `Nginx Web Server, Nginx Plus`).
- `CVE-2024-23897.json` (TCS-140): Jenkins, `defaultStatus: "affected"` with only `unaffected` entries (`lessThan "*"` and `"2.426.*"` forms). CISA-ADP CVSS 9.8, no CNA metric.
- `CVE-2024-24557.json` (TCS-140): moby, text ranges `">= 25.0.0, < 25.0.2"` and `" < 24.0.9"`.
- `CVE-2024-31449.json` (TCS-140): redis, text ranges `">= A, < B"` on 3 branches.
- `CVE-2026-152084.json`: outside product only (`ONLYOFFICE` / `Document Server`).
- `derived-CVE-2024-7347-plus-openssl.json`: the reduced fixture with 2 catalog products. It is `CVE-2024-7347.json` with one `OpenSSL` / `OpenSSL` entry appended, whose version strings are the first 2 entries of the real record CVE-2024-5535. The vendor and product strings come from that real record.

- TCS-144: `CVE-2023-38545.json` (curl, the empty range `8.4.0 lessThan 8.4.0`), `CVE-2023-2650.json` (OpenSSL, the empty range `3.1.1 lessThan 3.1.1`), `CVE-2025-24813.json` and `CVE-2024-56337.json` (Tomcat, milestone bounds `9.0.0.M1` and `11.0.0-M1`). The PAN-OS and IOS XE records were not saved; their tests use the CNA vendor and product strings only.
