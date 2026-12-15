// vendor-paloalto (TCS-128): Palo Alto Networks security advisories as CSAF 2.0.
// Registered in defaultRegistry; sources row and ledger table: migration 0040.
import { csafIngester } from "./csaf";

// Code fallback for sources.config_json.index_url of the vendor-paloalto row.
export const vendorPaloalto = csafIngester({ id: "vendor-paloalto", table: "vendor_paloalto_docs", indexUrl: "https://security.paloaltonetworks.com/json/", indexFormat: "json", docBase: "https://security.paloaltonetworks.com/csaf/" });
