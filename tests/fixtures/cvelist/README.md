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
| `CVE-2026-152084.json` | release `cve_2026-12-15_0200Z`, delta zip `deltaCves/` | `13ff29d030a390e8` |
| `derived-CVE-2024-7347-plus-openssl.json` | DERIVED (see below) | `a899cbde54cc4f3b` |

- `CVE-2024-7347.json`: catalog product nginx (`F5` / `NGINX Open Source`) plus `F5` / `NGINX Plus` (outside the catalog).
- `CVE-2021-23017.json`: free-text version (vendor `n/a`, product `Nginx Web Server, Nginx Plus`).
- `CVE-2026-152084.json`: outside product only (`ONLYOFFICE` / `Document Server`).
- `derived-CVE-2024-7347-plus-openssl.json`: the reduced fixture with 2 catalog products. It is `CVE-2024-7347.json` with one `OpenSSL` / `OpenSSL` entry appended, whose version strings are the first 2 entries of the real record CVE-2024-5535. The vendor and product strings come from that real record.
