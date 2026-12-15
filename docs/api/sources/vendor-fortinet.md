# Source: vendor-fortinet

The `vendor-fortinet` source reads the Fortinet PSIRT CSAF advisories (TCS-128). Ingester: `src/ingest/vendor-fortinet.ts`, on the shared CSAF reader `src/ingest/csaf.ts`.

- Index URL: https://filestore.fortinet.com/fortiguard/rss/ir.xml (`config_json.index_url`).
- Format: an RSS feed; each `<item>` has a `<csaf:link>` to the CSAF 2.0 document and a `<pubDate>`.
- Cadence: every 10 minutes, on the `*/10 * * * *` cron. A run reads only index entries newer than `config_json.cursor`.
- Products: FortiOS, FortiManager, FortiProxy (`fortinet:fortios`, `fortinet:fortimanager`, `fortinet:fortiproxy`). A document product with no enabled `product_catalog` alias is skipped, with no write.
- Versions: comparator `fortios`, dotted numeric versions, `7.4.3 < 7.4.10`. Any other version string is `invalid_version`.
- Merge: for the same CVE and product, the vendor affected and fixed versions take priority over the `cvelist` row.
- Run report (TCS-138): the run summary is `index_entries`, `new_entries`, `documents_fetched` and `advisories_written`. An index that reads 0 entries (an HTML error page, an empty feed) is a failed run. A good read sets `sources.last_index_at` and `last_index_entries`.

## Knobs (`sources.config_json`)

- `max_docs_per_tick` (default 20): document fetches per run.
- `max_writes_per_tick` (default 200): advisory upserts per run. The rest waits for the next run.
- `retry_after_s` (default 21600): wait before a failed document is fetched again.
- `max_attempts` (default 5): fetch tries before a failed row is terminal (`next_check_at` NULL).

## Ledger: `vendor_fortinet_docs`

One row per CSAF document id, with state `ok`, `empty` (parsed, no catalog product), `pending` or `failed`, the attempt count and the next check time. A document that does not parse is `failed` with a warning and makes 0 advisory writes. `GET /v1/status` shows the counts by state. Retention: docs/RETENTION.md.
