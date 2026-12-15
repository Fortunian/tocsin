-- TCS-129: the nvd-cpe source. It reads NVD CVE 2.0 by lastModified window
-- and writes CPE ranges only for CVEs that name a product_catalog row.
-- Config knobs (fallbacks in src/ingest/nvd-cpe.ts):
--   cursor               lastModified high-water mark (ISO)
--   max_writes_per_tick  advisory upserts per tick
-- No new table: the source writes advisories through upsertAdvisory and keeps
-- its seen-markers in the CURSORS KV.
INSERT OR IGNORE INTO sources (id, kind, enabled, config_json, coverage_since) VALUES
  ('nvd-cpe', 'nvd-cpe', 1, '{"cursor":"2026-12-15T00:00:00.000Z","max_writes_per_tick":200}', NULL);
