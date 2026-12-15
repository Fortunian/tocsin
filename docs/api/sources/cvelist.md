# Source: cvelist

CVE records from CVEProject/cvelistV5, read as release deltas after the stored cursor (`sources.config_json.cursor`). Only products in enabled `product_catalog` rows are stored, as ecosystem `product` and component `vendor:product`. `max_writes_per_tick` in `config_json` caps the writes of one run. Added by TCS-124 (migration 0039).
