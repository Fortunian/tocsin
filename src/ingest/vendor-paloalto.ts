// The vendor-paloalto ingester (TCS-128): Palo Alto Networks security
// advisories. Index: the JSON list (array of {ID, updated, ...}); each
// advisory has a CSAF VEX document at <doc_url_base><ID>. Documents go through
// the shared CSAF reader and the ledger table vendor_paloalto_docs
// (src/ingest/csaf.ts).
import { urlConfig } from "./config";
import { CsafFormatError, runCsafIngester, type CsafVendor, type IndexEntry } from "./csaf";
import type { Ingester } from "./types";

const DOC_URL_BASE = "https://security.paloaltonetworks.com/csaf/";

export function readPaloaltoIndex(text: string, base: string): IndexEntry[] {
  const list: unknown = JSON.parse(text);
  if (!Array.isArray(list)) throw new CsafFormatError("Palo Alto index is not a JSON array");
  const out: IndexEntry[] = [];
  for (const e of list as { ID?: unknown; updated?: unknown }[]) {
    if (typeof e?.ID !== "string" || !/^[A-Za-z0-9-]+$/.test(e.ID) || typeof e.updated !== "string") continue;
    const t = new Date(e.updated);
    if (Number.isNaN(t.getTime())) continue;
    out.push({ doc_id: e.ID, url: `${base}${e.ID}`, updated_at: t.toISOString() });
  }
  return out;
}

export const PALOALTO: CsafVendor = {
  source: "vendor-paloalto",
  table: "vendor_paloalto_docs",
  indexUrl: "https://security.paloaltonetworks.com/json/",
  readIndex: (text, cfg, id) => readPaloaltoIndex(text, urlConfig(cfg, id, "doc_url_base", DOC_URL_BASE)),
};

export const vendorPaloalto: Ingester = {
  id: "vendor-paloalto",
  run: (ctx) => runCsafIngester(PALOALTO, ctx),
};
