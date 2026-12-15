-- TCS-126: email delivery of watch list alerts. Additive only: one index and
-- 5 settings rows. No new table, so no new retention rule: the rows of email
-- lists are deliveries rows (retention.deliveries_*), and the per-key alert
-- windows 'alert:<key_id>:<YYYY-MM-DD>' are send_counters rows
-- (retention.send_counters_*). docs/RETENTION.md.
-- INSERT OR IGNORE keeps a re-run safe and never overwrites an edited value.

-- The alert claim (src/mail/alerts.ts ALERT_CLAIM_SQL):
--   WHERE watchlist_id = ? AND status IN ('pending', 'sending') AND next_at <= ? ORDER BY status, next_at
-- and the result writes of the same rows. Not a left prefix of
-- idx_deliveries_watchlist_cursor (watchlist_id, cursor).
-- EXPLAIN QUERY PLAN on 1,000 email lists and 5,000 deliveries rows, with and
-- without ANALYZE (tests/mail/alert-plan.tcs-126.test.ts):
--   SEARCH deliveries USING COVERING INDEX sqlite_autoindex_deliveries_1 (watchlist_id=? AND advisory_id=?)
--   LIST SUBQUERY 1
--   SEARCH deliveries USING INDEX idx_deliveries_watchlist_status_next_at (watchlist_id=? AND status=? AND next_at<?)
--   CREATE BLOOM FILTER
CREATE INDEX IF NOT EXISTS idx_deliveries_watchlist_status_next_at ON deliveries (watchlist_id, status, next_at);

-- Most alert mails per API key per UTC day (window 'alert:<key_id>:<day>' in send_counters).
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.alerts_per_key_per_day', '20');
-- Most email lists one cron tick mails; the rest wait for the next tick.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.alerts_lists_per_tick', '200');
-- Most advisories in one alert mail; more due rows go in the next tick's mail.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.alerts_max_items', '100');
-- A claimed (sending) email row is held this many seconds, then the next tick may claim it again.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.alerts_lease_seconds', '300');
-- Origin of the unsubscribe link in every alert mail.
INSERT OR IGNORE INTO settings (key, value) VALUES ('mail.unsubscribe_base_url', 'https://tocsin.sh');
