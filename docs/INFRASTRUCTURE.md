# Tocsin for infrastructure

Tocsin watches the products you run, not only the packages you install. Name a product and a version, such as nginx 1.20.0, and Tocsin tells you when a CVE affects that version.

## Where the data comes from

- NVD CVE API 2.0 (CPE match ranges): https://nvd.nist.gov/developers/vulnerabilities
- CVE List v5 (history back to 1999): https://github.com/CVEProject/cvelistV5
- CISA Known Exploited Vulnerabilities: https://www.cisa.gov/known-exploited-vulnerabilities-catalog

## Watch a stack

Create a watchlist, then send your products to it. The full request format is in the API docs (/docs).

```
curl -X POST "https://tocsin.sh/v1/watchlists/<id>/stack" -H "Authorization: Bearer <key>" -H "Content-Type: application/json" -d '{"items":[{"product":"nginx","version":"1.20.0"}]}'
```

Tocsin sends a webhook when a new CVE matches a product on the stack. The status page lists which catalog products have CVE data.
