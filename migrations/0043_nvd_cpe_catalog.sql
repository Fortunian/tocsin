-- TCS-129: the nvd-cpe source (rollout #123, wave 6 of 6). One sources row.
-- Additive only: no table, no column, no index. INSERT OR IGNORE: a re-run adds no row.
-- Each config_json key is a knob with a code fallback in src/ingest/nvd-cpe.ts
-- (NVD_CPE_DEFAULTS):
--   cursor               the lastModEndDate of the last NVD window read and written in
--                        full. The seed is the fetch date of tests/fixtures/nvd-cpe/.
--   max_writes_per_tick  advisory upserts per tick; the rest waits for the next tick.
-- Older CVEs come from the CVE List v5 history backfill (POST /v1/internal/import-product).
-- Per-CVE dedup marker: KV CURSORS nvdcpe:seen:<CVE> = the NVD lastModified.
INSERT OR IGNORE INTO sources (id, kind, enabled, config_json) VALUES
  ('nvd-cpe', 'nvd-cpe', 1, '{"cursor":"2026-12-15T00:00:00.000Z","max_writes_per_tick":200}');
