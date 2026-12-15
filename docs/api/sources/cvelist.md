# Source: cvelist

The `cvelist` source reads the delta files of the CVE List (`CVEProject/cvelistV5`) after the stored cursor.
It keeps only records whose `affected.vendor` and `affected.product` resolve to an enabled `product_catalog` row.
Each record becomes one advisory with ecosystem `product` and component `vendor:product`.
A run stops at `config_json.max_writes_per_tick` writes. The rest waits for the next run.
