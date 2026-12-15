// vendor-cisco (TCS-128): Cisco PSIRT public CSAF 2.0 data, no credential.
// Registered in defaultRegistry; sources row and ledger table: migration 0040.
import { csafIngester } from "./csaf";

// Code fallback for sources.config_json.index_url of the vendor-cisco row.
export const vendorCisco = csafIngester({ id: "vendor-cisco", table: "vendor_cisco_docs", indexUrl: "https://www.cisco.com/.well-known/csaf/changes.csv" });
