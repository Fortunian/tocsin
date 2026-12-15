-- TCS-125: stack watch (POST /v1/watchlists/:id/stack, GET /v1/products).
-- Additive only: 2 columns, 1 plan value, 1 settings row. No new table, so no
-- new retention rule: stack rows live in watchlist_dependencies and are
-- deleted with their list, as lockfile rows are (migrations/0028).

-- Plan limit (CLAUDE.md rule 5): most items one stack upload stores.
ALTER TABLE plans ADD COLUMN max_stack_items INTEGER;
UPDATE plans SET max_stack_items = 500 WHERE id = 'free' AND max_stack_items IS NULL;

-- Where a stored dependency came from: NULL = a lockfile upload, 'stack' = a
-- stack upload. A text column, not a CHECK list: the set can grow.
ALTER TABLE watchlist_dependencies ADD COLUMN source TEXT;

-- Most products one GET /v1/products answer lists (read as 1..100, rule 8).
-- The search reads the product_aliases primary key (alias range) and the
-- product_catalog primary key; tests/routes/products.tcs-125.test.ts has the
-- EXPLAIN QUERY PLAN proof.
INSERT OR IGNORE INTO settings (key, value) VALUES ('products.search_page_cap', '100');
