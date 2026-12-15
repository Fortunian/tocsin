# Source: vendor-cisco

The `vendor-cisco` source reads the Cisco PSIRT CSAF advisories (TCS-128). Ingester: `src/ingest/vendor-cisco.ts`, on the shared CSAF reader `src/ingest/csaf.ts`.

- Index URL: https://www.cisco.com/.well-known/csaf/changes.csv (`config_json.index_url`).
- Format: a CSV file, one `<path>,<timestamp>` line per CSAF 2.0 document, newest first; the document URL is `doc_url_base` plus the path.
- Cadence: every 10 minutes, on the `*/10 * * * *` cron. A run reads only index entries newer than `config_json.cursor`.
- Products: IOS XE, ASA (`cisco:ios_xe`, `cisco:adaptive_security_appliance_software`). A document product with no enabled `product_catalog` alias is skipped, with no write.
- Versions: comparator `iosxe`, numeric parts and an optional lowercase letter, `17.9.4 < 17.9.4a < 17.9.5`. Any other version string is `invalid_version`.
- Merge: for the same CVE and product, the vendor affected and fixed versions take priority over the `cvelist` row.
- Run report (TCS-138): the run summary is `index_entries`, `new_entries`, `documents_fetched` and `advisories_written`. An index that reads 0 entries (an HTML error page, an empty feed) is a failed run. A good read sets `sources.last_index_at` and `last_index_entries`.
- Import mode (TCS-138 C1): cisco.com answers HTTP 403 to Cloudflare Workers egress, so the Worker does not fetch it. Migration 0049 sets `config_json.fetch = "import"`. The GitHub Actions job `.github/workflows/import-cisco.yml` reads the feed and posts it to the import route. In import mode the cron makes 0 fetch calls. It reads `sources.last_index_at` and records a failed run when that value is null or older than `config_json.import_max_age_hours` (default 48).
- Import route (Bearer `IMPORT_TOKEN`): `GET /v1/internal/import-csaf/vendor-cisco` (cursor, last index read, due documents), `POST /v1/internal/import-csaf/vendor-cisco/index` (the raw index text; 0 entries answers 422), `POST /v1/internal/import-csaf/vendor-cisco/documents` (at most `max_docs_per_tick` items). The route never fetches a URL. A source that is not in import mode answers 409.

## Knobs (`sources.config_json`)

- `max_docs_per_tick` (default 20): document fetches per run.
- `max_writes_per_tick` (default 200): advisory upserts per run. The rest waits for the next run.
- `retry_after_s` (default 21600): wait before a failed document is fetched again.
- `max_attempts` (default 5): fetch tries before a failed row is terminal (`next_check_at` NULL).

## Ledger: `vendor_cisco_docs`

One row per CSAF document id, with state `ok`, `empty` (parsed, no catalog product), `pending` or `failed`, the attempt count and the next check time. A document that does not parse is `failed` with a warning and makes 0 advisory writes. `GET /v1/status` shows the counts by state. Retention: docs/RETENTION.md.
