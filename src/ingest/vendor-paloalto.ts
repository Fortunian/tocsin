// vendor-paloalto (TCS-128): Palo Alto Networks security advisories in CSAF
// 2.0, read by the shared reader in ./csaf. URLs are knobs
// (sources.config_json); these are the code fallbacks.
import { makeCsafIngester } from "./csaf";

export const vendorPaloalto = makeCsafIngester("vendor-paloalto", {
  index_url: "https://security.paloaltonetworks.com/csaf/changes.csv",
  doc_url_base: "https://security.paloaltonetworks.com/csaf/",
});
