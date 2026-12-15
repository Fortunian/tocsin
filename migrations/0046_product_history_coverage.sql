-- TCS-138: per-product coverage and the vendor index read.
-- Additive only: 4 ADD COLUMN on 2 existing reference tables. No new table,
-- no DROP, no rename, no CHECK list. Every column has a default or allows NULL.
--
-- product_catalog.history_complete / coverage_since: coverage of the
-- `product` namespace is per product. A product is complete only when its own
-- history import finished (history_complete = 1). Every product starts at 0:
-- no product history is imported yet, so no product may read complete.
--   Writer: markProductHistoryComplete (src/check/product.ts), called by the
--     product history import route after the last batch of one product.
--   Readers: PRODUCT_ALIAS_SQL (src/check/product.ts, POST /v1/check and the
--     stack upload route) and the product coverage read of GET /v1/status
--     (src/site/data.ts, loadStatus).
--   Indexes: the check read joins on the product_catalog PRIMARY KEY (id), the
--     same seeks tests/routes/check-plan.tcs-124.test.ts pins. The status read
--     is a bounded read of the whole catalog (under 200 rows, migration 0039).
--   The UPDATE of the writer uses the PRIMARY KEY (WHERE id = ?).
--
-- sources.last_index_at / last_index_entries: the time and entry count of the
-- last vendor CSAF index read that returned at least 1 entry. A failed index
-- read (non-2xx, network error, 0 entries) does not write them.
--   Writer: runCsafIngester (src/ingest/csaf.ts), one UPDATE ... WHERE id = ?
--     (PRIMARY KEY) per good index read.
--   Readers: STATUS_SOURCES_SQL (src/site/data.ts, GET /v1/status).
--
-- Rows in 12 months: product_catalog under 200, sources about 20.
-- Retention (docs/RETENTION.md): reference rows, the same rule as the
-- product_catalog and sources sections. The columns are updated in place and
-- add no row per run. No delete job.
ALTER TABLE product_catalog ADD COLUMN history_complete INTEGER NOT NULL DEFAULT 0;
ALTER TABLE product_catalog ADD COLUMN coverage_since TEXT;
ALTER TABLE sources ADD COLUMN last_index_at TEXT;
ALTER TABLE sources ADD COLUMN last_index_entries INTEGER;
