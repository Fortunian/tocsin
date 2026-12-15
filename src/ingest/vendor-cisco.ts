// vendor-cisco (TCS-128): Cisco PSIRT public CSAF data (no credential; not the
// openVuln API), read by the shared reader in ./csaf. URLs are knobs
// (sources.config_json); these are the code fallbacks.
import { makeCsafIngester } from "./csaf";

export const vendorCisco = makeCsafIngester("vendor-cisco", {
  index_url: "https://www.cisco.com/.well-known/csaf/changes.csv",
  doc_url_base: "https://www.cisco.com/.well-known/csaf/",
});
