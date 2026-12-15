// vendor-fortinet (TCS-128): FortiGuard PSIRT advisories in CSAF 2.0, read by
// the shared reader in ./csaf. URLs are knobs (sources.config_json); these are
// the code fallbacks.
import { makeCsafIngester } from "./csaf";

export const vendorFortinet = makeCsafIngester("vendor-fortinet", {
  index_url: "https://filestore.fortinet.com/fortiguard/psirt/csaf/changes.csv",
  doc_url_base: "https://filestore.fortinet.com/fortiguard/psirt/csaf/",
});
