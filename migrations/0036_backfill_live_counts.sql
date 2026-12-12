-- TCS-111: live coverage counts per OSV ecosystem. Additive only: 3 nullable columns.
-- Writer: the daily count job src/cron/osv-coverage-count.ts (cron 41 4 * * *).
-- `live_stored`: distinct OSV ids stored now (backfill plus the incremental cron),
-- from advisory_sources (source osv) joined to advisories.ecosystem.
-- `live_skipped`: the withdrawn and MAL- ids the ingest leaves out: the ids in OSV's
-- current <eco>/modified_id.csv with a skip prefix (osv config skip_id_prefixes),
-- plus the withdrawn part of the backfill `skipped` count.
-- `live_counted_at`: when the job wrote both.
-- Readers: GET /v1/status coverage (src/site/data.ts) and scripts/launch-check.sh cov-count.
-- Indexes: none new. Every read and write is by the primary key `ecosystem` or a
-- full read of a table with one row per enabled ecosystem (12 today).
-- Retention: the table does not grow; the job overwrites the values in place (docs/RETENTION.md).
ALTER TABLE backfill ADD COLUMN live_stored INTEGER;
ALTER TABLE backfill ADD COLUMN live_skipped INTEGER;
ALTER TABLE backfill ADD COLUMN live_counted_at TEXT;
