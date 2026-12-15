-- TCS-139: email alert hardening. Additive only: one nullable column and
-- 4 settings rows. No new table and no new index, so no new retention rule
-- (deliveries rows keep retention.deliveries_*).
-- INSERT OR IGNORE keeps a re-run safe and never overwrites an edited value.
--
-- deliveries.send_key (T5): the idempotency key of the one alert mail a group
-- of rows was sent in: sha256 hex of the list id and the sorted advisory ids.
-- The alert pass stamps it before the send and re-sends a group only with the
-- same key, so the provider dedups a repeat (src/mail/alerts.ts). Nullable:
-- rows from before this migration, and every webhook row, keep NULL.
-- No new index: every read of send_key is inside the existing
-- idx_deliveries_watchlist_status_next_at range of one list (migration 0037).
-- EXPLAIN QUERY PLAN on 1,000 email lists and 5,000 deliveries rows, with and
-- without ANALYZE (tests/mail/alert-plan.tcs-139.test.ts):
-- ALERT_CLAIM_SQL (now with send_key IS NULL):
--   SEARCH deliveries USING COVERING INDEX sqlite_autoindex_deliveries_1 (watchlist_id=? AND advisory_id=?)
--   LIST SUBQUERY 1
--   SEARCH deliveries USING INDEX idx_deliveries_watchlist_status_next_at (watchlist_id=? AND status=? AND next_at<?)
--   CREATE BLOOM FILTER
--   SCALAR SUBQUERY 2
--   SEARCH w USING INDEX sqlite_autoindex_watchlists_1 (id=?)
-- ALERT_GROUP_CLAIM_SQL:
--   SEARCH deliveries USING INDEX idx_deliveries_watchlist_status_next_at (watchlist_id=? AND status=? AND next_at<?)
--   SCALAR SUBQUERY 2
--   SEARCH w USING INDEX sqlite_autoindex_watchlists_1 (id=?)
--   SCALAR SUBQUERY 1
--   SEARCH deliveries USING INDEX idx_deliveries_watchlist_status_next_at (watchlist_id=? AND status=? AND next_at<?)
ALTER TABLE deliveries ADD COLUMN send_key TEXT;

-- Most alert mails per UTC day, all lists together (window 'alertday:<day>' in
-- send_counters). Must stay below mail.daily_send_cap (500), so key-confirm mail
-- always has room. src/mail/alerts.ts FALLBACK_ALERTS_DAILY_CAP.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.alerts_daily_cap', '400');
-- Fetch timeout of one provider send, in ms. Must stay below the lease
-- (mail.alerts_lease_seconds). src/mail/alerts.ts FALLBACK_SEND_TIMEOUT_MS.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.send_timeout_ms', '10000');
-- Wait between two alert sends in one pass, in ms (Resend default 2 requests
-- per second; source: assumed). src/mail/alerts.ts FALLBACK_SEND_INTERVAL_MS.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.send_interval_ms', '500');
-- After a provider 429 or 5xx, the rows wait this many seconds, attempt
-- unchanged. src/mail/alerts.ts FALLBACK_PROVIDER_RETRY_SECONDS.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.provider_retry_seconds', '300');
