-- TCS-129 r2: each source's own ranges on its advisory_sources row.
-- Additive only: one nullable column. A NULL is a row written before this migration.
-- ranges_json = {"affected":[...],"fixed_versions":[...]} as that source last sent them.
-- src/ingest/upsert.ts rebuilds advisories.doc_json affected and fixed_versions as
-- the owner's ranges plus the current nvd-cpe ranges, so a creator update keeps
-- the NVD ranges and a narrowed NVD range replaces the old one.
-- Reads use the existing PK (source, source_id) and idx_advisory_sources_advisory_id.
ALTER TABLE advisory_sources ADD COLUMN ranges_json TEXT;
