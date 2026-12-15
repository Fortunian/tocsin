# vendor-fortinet fixture (TCS-128)

NOT a live fetch. The build box had no outbound network (proxy 403) when T1 ran,
so this CSAF 2.0 document is hand-built in the CSAF 2.0 shape. Its CVE, product
names and affected/fixed versions copy the vendor's public advisory FG-IR-24-015
(https://fortiguard.fortinet.com/psirt/FG-IR-24-015). One out-of-catalog product (`OutOfCatalogProduct`) checks that unknown
products are skipped.

- Index format: provider `changes.csv` (`"<path>","<timestamp>"` per line).
- Document format: CSAF 2.0 (`document.csaf_version`, `product_tree.branches`).

A later step must replace these files with one real document and index fetched
from the live feed, and record the URL and fetch time here.
