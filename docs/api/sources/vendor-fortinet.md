# Source: vendor-fortinet

The `vendor-fortinet` source reads the Fortinet CSAF 2.0 feed (TCS-128).

- Index: `https://filestore.fortinet.com/fortiguard/psirt/csaf/changes.csv` (`changes.csv`, one `"<path>","<timestamp>"` line per document).
- Documents: `https://filestore.fortinet.com/fortiguard/psirt/csaf/<path>`, CSAF 2.0 JSON.
- Cadence: the `*/10 * * * *` cron runs the ingester. A run reads only index lines newer than the stored cursor.
- Products: FortiOS, FortiManager, FortiProxy. A product with no enabled `product_catalog` alias is skipped. Versions compare with the `fortios` comparator.
- Output: one advisory per (CVE, catalog product), ecosystem `product`, component `vendor:product`. The vendor's fixed versions take priority over the `cvelist` row of the same CVE and product.
- A range that does not parse is stored as free text with a warning. It is never reported as clean.

## Knobs (`sources.config_json` of row `vendor-fortinet`)

- `index_url`, `doc_url_base`: the feed URLs above.
- `cursor`: the last `changes.csv` timestamp read.
- `max_docs_per_tick` (default 20): documents fetched per run.
- `max_writes_per_tick` (default 200): advisory writes per run. The rest waits for the next run.
- `retry_after_s` (default 21600) and `max_attempts` (default 5): retry of a failed fetch.
- `d1_retry_attempts` (default 5) and `d1_retry_base_ms` (default 1000): D1 retry.

## Ledger

Table `vendor_fortinet_docs`, registered in `src/ingest/ledgers.ts`: one row per document path, state `ok`, `empty` (parsed, no catalog product), `pending` or `failed`. Index `(state, next_check_at)` serves the due read and the `/v1/status` counts. A document in an unknown format is `failed` with no next check, a warning and 0 advisory writes. Retention: see `docs/RETENTION.md`.
