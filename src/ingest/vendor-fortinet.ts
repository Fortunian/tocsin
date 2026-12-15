// vendor-fortinet (TCS-128): FortiGuard PSIRT advisories as CSAF 2.0.
// Registered in defaultRegistry; sources row and ledger table: migration 0040.
import { csafIngester } from "./csaf";

// Code fallback for sources.config_json.index_url of the vendor-fortinet row.
export const vendorFortinet = csafIngester({ id: "vendor-fortinet", table: "vendor_fortinet_docs", indexUrl: "https://filestore.fortinet.com/fortiguard/rss/ir.xml", indexFormat: "rss" });
