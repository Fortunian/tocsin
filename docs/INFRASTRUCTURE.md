# Tocsin for infrastructure

Tocsin watches the products you run, not only the packages you install. Name a product and a version, such as nginx 1.20.0, and Tocsin tells you when a CVE affects that version.

## Where the data comes from

- NVD CVE API 2.0 (CPE match ranges): https://nvd.nist.gov/developers/vulnerabilities
- CVE List v5 (history back to 1999): https://github.com/CVEProject/cvelistV5
- CISA Known Exploited Vulnerabilities: https://www.cisa.gov/known-exploited-vulnerabilities-catalog

## Imports that run in GitHub Actions

- Product history (TCS-129, TCS-138): the `backfill-product` workflow posts the CVE List v5 records to `/v1/internal/import-product`. The final batch of a full pass sets `history_complete = 1` and `coverage_since` on each enabled catalog product that was in the catalog when the pass started. The answer counts them in `products_marked`. Until then `/v1/check` reports that product as `complete: false`.
- Cisco (TCS-138): cisco.com answers HTTP 403 to Workers egress. The `import-cisco` workflow (`.github/workflows/import-cisco.yml`, cron `23 */6 * * *`) reads the Cisco CSAF feed and posts it to `/v1/internal/import-csaf/vendor-cisco`. It needs the repo secret `TOCSIN_IMPORT_TOKEN` (the same value as the worker secret `IMPORT_TOKEN`). To run it by hand: Actions, `import-cisco`, "Run workflow". The source details are in docs/api/sources/vendor-cisco.md.
- Fallback: if the Actions job also gets HTTP 403, run `UPDATE sources SET enabled = 0 WHERE id = 'vendor-cisco'`. Cisco products then stay `complete: false`. Say so in the PR or incident note.
- launch-check: with `PRODUCT_CHECK=1`, the `vendor-index` check FAILs each enabled `vendor-*` source whose `last_index_at` is null or older than `VENDOR_MAX_AGE_HOURS` (default 48).

## Watch a stack

Create a watchlist, then send your products to it. The full request format is in the API docs (/docs).

```
curl -X POST "https://tocsin.sh/v1/watchlists/<id>/stack" -H "Authorization: Bearer <key>" -H "Content-Type: application/json" -d '{"items":[{"product":"nginx","version":"1.20.0"}]}'
```

Tocsin sends a webhook when a new CVE matches a product on the stack. The status page lists which catalog products have CVE data.
