# Source: nvd-cpe (later wave)

Not built yet. `src/ingest/nvd-cpe.ts` is the seam for this source. It has no `sources` row and no ingester in `defaultRegistry`.

## Ranges per source (TCS-129 r2)

Each source keeps its last ranges on its `advisory_sources` row (`ranges_json`, migration 0045). Every write rebuilds `affected` and `fixed_versions` as the owner ranges plus the current nvd-cpe ranges. A creator update keeps the NVD ranges. A narrowed NVD range replaces the old one.
