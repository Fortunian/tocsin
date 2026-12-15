-- osv_id_checks: one row per OSV id that the daily coverage count found in
-- OSV's <ecosystem>/modified_id.csv but not stored, after one OSV API read of it.
-- Additive only: 1 new table, 1 index, 2 nullable backfill columns, 6 settings rows.
--
-- Writer: the daily count job src/cron/osv-coverage-count.ts (cron 41 4 * * *),
-- after GET <api_base>/v1/vulns/<id>. Outcome (validated in code, no CHECK list):
--   withdrawn  OSV marks the record withdrawn: it counts in backfill.live_skipped
--   gap        OSV has a record we do not store: a real ingest miss
--   rejected   the ingest refuses the record (detail = the normalizeOsv reason)
--   not_found  the OSV API answers 404
-- Readers: the same job (the chunk read LEFT JOINs the row by its primary key,
-- so a fresh row is not read again: dedup before the OSV API call) and its
-- retention deletes. The outcome reaches GET /v1/status through
-- backfill.live_skipped and backfill.live_missing_sample.
-- Indexes:
--   PRIMARY KEY (ecosystem, osv_id)  the chunk LEFT JOIN (ecosystem=? AND osv_id=?),
--                                    the upsert, and the delete of ids now stored
--   idx_osv_id_checks_checked_at     the age delete ORDER BY checked_at LIMIT n
-- EXPLAIN QUERY PLAN proof on 72,000 seeded Debian advisories (217,000 source rows):
-- tests/cron/osv-coverage-count.tcs-130.test.ts ("72,000 Debian advisories"):
--   chunk read:   SEARCH c USING INDEX sqlite_autoindex_osv_id_checks_1 (ecosystem=? AND osv_id=?) LEFT-JOIN
--   age delete:   SEARCH osv_id_checks USING COVERING INDEX idx_osv_id_checks_checked_at (checked_at<?)
--   stored delete: SEARCH osv_id_checks USING COVERING INDEX sqlite_autoindex_osv_id_checks_1 (ecosystem=? AND osv_id=?)
-- Rows in 12 months: at most the OSV ids we do not store (withdrawn + rejected +
-- gaps), about 2,000 today, under 10,000 in 12 months.
-- Retention, both in the same job and reported as checks_deleted in its summary line:
--   (a) a row whose id the count finds stored is deleted in that run;
--   (b) rows with checked_at older than osv.coverage.check_retention_days (180)
--       are deleted, at most osv.coverage.check_retention_batch (1000) per run.
--   A missing id is read again every osv.coverage.recheck_days (30), so (b) only
--   removes the rows of ids that OSV no longer lists.
CREATE TABLE IF NOT EXISTS osv_id_checks (
  ecosystem TEXT NOT NULL,
  osv_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (ecosystem, osv_id)
);
CREATE INDEX IF NOT EXISTS idx_osv_id_checks_checked_at ON osv_id_checks (checked_at);

-- live_missing: the ids of today's CSV that are neither stored nor skipped.
-- live_missing_sample: JSON [{"id": "...", "cause": "gap|rejected|not_found|unchecked"}],
-- at most osv.coverage.missing_sample items. Same writer and readers as live_stored (0036).
ALTER TABLE backfill ADD COLUMN live_missing INTEGER;
ALTER TABLE backfill ADD COLUMN live_missing_sample TEXT;

-- Ids per chunk statement of the stored count (one json_each read per chunk).
INSERT OR IGNORE INTO settings (key, value) VALUES ('osv.coverage.chunk_ids', '1000');
-- OSV API reads per ecosystem per run for ids not stored and not checked.
INSERT OR IGNORE INTO settings (key, value) VALUES ('osv.coverage.check_max_per_ecosystem', '40');
-- A check row younger than this is used as is; an older one is read again.
INSERT OR IGNORE INTO settings (key, value) VALUES ('osv.coverage.recheck_days', '30');
-- Age delete of check rows (retention (b)).
INSERT OR IGNORE INTO settings (key, value) VALUES ('osv.coverage.check_retention_days', '180');
INSERT OR IGNORE INTO settings (key, value) VALUES ('osv.coverage.check_retention_batch', '1000');
-- Items in backfill.live_missing_sample.
INSERT OR IGNORE INTO settings (key, value) VALUES ('osv.coverage.missing_sample', '5');
