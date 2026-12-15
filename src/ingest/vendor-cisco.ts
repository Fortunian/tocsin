// The vendor-cisco ingester (TCS-128): Cisco's public CSAF feed, no credential
// (not the openVuln API). Index: changes.csv, lines "<year>/<id>.json,<ISO time>",
// newest first. Documents go through the shared CSAF reader and the ledger
// table vendor_cisco_docs (src/ingest/csaf.ts).
import { urlConfig } from "./config";
import { runCsafIngester, type CsafVendor, type IndexEntry } from "./csaf";
import type { Ingester } from "./types";

const DOC_URL_BASE = "https://www.cisco.com/.well-known/csaf/";

export function readCiscoIndex(text: string, base: string): IndexEntry[] {
  const out: IndexEntry[] = [];
  for (const raw of text.split("\n")) {
    const [path, time] = raw.trim().replace(/"/g, "").split(",");
    const id = path ? /([^/]+)\.json$/.exec(path)?.[1] : undefined;
    const t = time ? new Date(time) : null;
    if (!path || !id || !t || Number.isNaN(t.getTime())) continue;
    out.push({ doc_id: id, url: new URL(path, base).href, updated_at: t.toISOString() });
  }
  return out;
}

export const CISCO: CsafVendor = {
  source: "vendor-cisco",
  table: "vendor_cisco_docs",
  indexUrl: "https://www.cisco.com/.well-known/csaf/changes.csv",
  readIndex: (text, cfg, id) => readCiscoIndex(text, urlConfig(cfg, id, "doc_url_base", DOC_URL_BASE)),
};

export const vendorCisco: Ingester = {
  id: "vendor-cisco",
  run: (ctx) => runCsafIngester(CISCO, ctx),
};
