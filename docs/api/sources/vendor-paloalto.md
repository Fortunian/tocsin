# Source: vendor-paloalto

The `vendor-paloalto` source reads the Palo Alto Networks CSAF 2.0 advisories.
Index: `https://security.paloaltonetworks.com/json/` (JSON array of `{ID, updated, ...}`). Document: `https://security.paloaltonetworks.com/csaf/<ID>` (config `doc_url_base`).
Format: one CSAF 2.0 JSON document per advisory. `src/ingest/csaf.ts` reads it; `src/ingest/vendor-paloalto.ts` is the seam.
Cadence: the ingest cron, every 10 minutes (`*/10 * * * *`). A run reads only index lines after the stored cursor.
It keeps only products that resolve to an enabled `product_catalog` row. Each (CVE, product) becomes one advisory with ecosystem `product` and component `vendor:product`.
The vendor's affected and fixed versions take priority over the `cvelist` row of the same CVE and product.
A document that does not parse writes a warning and no advisory.

Knobs (`sources.config_json`): `index_url`, `max_docs_per_tick` (default 20), `max_writes_per_tick` (default 200), `retry_after_s` (default 21600), `max_attempts` (default 5), `d1_retry_attempts`, `d1_retry_base_ms`.

Ledger: `vendor_paloalto_docs`, one row per document, state `ok`, `empty`, `pending` or `failed`. A failed document is retried after `retry_after_s` until `max_attempts`. `GET /v1/status` shows the counts per state.
