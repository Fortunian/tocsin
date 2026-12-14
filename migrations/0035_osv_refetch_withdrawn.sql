-- TCS-116: OSV withdrew GHSA-fc5q-39xc-vjpf (picomatch) on 2026-11-18
-- (https://osv.dev/vulnerability/GHSA-fc5q-39xc-vjpf, "withdrawn": "2026-11-18T15:38:56Z").
-- The OSV cron stored the record before the withdrawal, and the cursor is past
-- its last modified time (2026-11-19), so no CSV page reads it again. The cron
-- now stores a withdrawn record with no affected range (src/ingest/osv-withdrawn.ts),
-- and re-reads each id of sources.config_json.refetch_ids of row osv once
-- (KV marker osv:refetch-done). This sets that list.
-- The cron clears nothing: a later operator may set the list to [].
-- Additive only: one UPDATE of one config row, no schema change. Other config keys are kept.
UPDATE sources SET config_json = json_set(COALESCE(config_json, '{}'), '$.refetch_ids', json('["GHSA-fc5q-39xc-vjpf"]'))
WHERE id = 'osv';
