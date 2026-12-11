-- TCS-111: live coverage figures per OSV ecosystem. Additive only (3 nullable columns).
-- `imported`/`skipped` are written only by a backfill run (POST /v1/internal/import),
-- so they freeze after it. These columns hold a daily snapshot of what is stored now:
--   live_stored   distinct OSV ids stored for the ecosystem (backfill plus incremental ingest)
--   live_skipped  MAX(backfill skipped, ids with a skip_id_prefixes prefix in today's modified_id.csv)
--   live_at       when the snapshot was taken (ISO, whole seconds)
-- Writer: src/cron/coverage-counts.ts (cron "29 5 * * *"), one UPDATE by PK per ecosystem.
-- Reader: src/site/data.ts STATUS_BACKFILL_SQL (/v1/status coverage), scripts/launch-check.sh cov-count.
-- Indexes: every read and write is by the primary key `ecosystem` or a full read of a
-- table with one row per enabled OSV ecosystem (12 today). No new index.
-- Retention: overwritten in place each day on at most one row per ecosystem; no growth.
ALTER TABLE backfill ADD COLUMN live_stored INTEGER;
ALTER TABLE backfill ADD COLUMN live_skipped INTEGER;
ALTER TABLE backfill ADD COLUMN live_at TEXT;
