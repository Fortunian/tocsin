// The vendor-fortinet ingester (TCS-128): FortiGuard PSIRT advisories.
// Index: the RSS feed ir.xml; each <item> has a <csaf:link> to the CSAF 2.0
// document and a <pubDate>. Documents go through the shared CSAF reader and
// the ledger table vendor_fortinet_docs (src/ingest/csaf.ts).
import { runCsafIngester, type CsafVendor, type IndexEntry } from "./csaf";
import type { Ingester } from "./types";

export function readFortinetIndex(text: string): IndexEntry[] {
  const out: IndexEntry[] = [];
  for (const item of text.split("<item>").slice(1)) {
    const link = /<csaf:link>\s*([^<\s]+)\s*<\/csaf:link>/.exec(item)?.[1];
    const date = /<pubDate>([^<]+)<\/pubDate>/.exec(item)?.[1];
    const id = link ? /(fg-ir-\d+-\d+)\.json$/i.exec(link)?.[1] : undefined;
    const t = date ? new Date(date) : null;
    if (!link || !id || !t || Number.isNaN(t.getTime())) continue;
    out.push({ doc_id: id.toUpperCase(), url: link, updated_at: t.toISOString() });
  }
  return out;
}

export const FORTINET: CsafVendor = {
  source: "vendor-fortinet",
  table: "vendor_fortinet_docs",
  indexUrl: "https://filestore.fortinet.com/fortiguard/rss/ir.xml",
  readIndex: (text) => readFortinetIndex(text),
};

export const vendorFortinet: Ingester = {
  id: "vendor-fortinet",
  run: (ctx) => runCsafIngester(FORTINET, ctx),
};
