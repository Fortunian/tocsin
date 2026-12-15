import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AdvisoryInput } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";

// TCS-128: a vendor-* source's affected/fixed_versions win over cvelist, in either order.
let seq = 0;
const newCve = () => `CVE-2098-${String(Date.now() % 1_000_000).padStart(6, "0")}${++seq}`;

function doc(source: string, sourceId: string, cve: string, fixed: string): AdvisoryInput {
  return {
    cve_ids: [cve],
    ecosystem: "product",
    component: "fortinet:fortios",
    affected: [{ introduced: "0", fixed }],
    fixed_versions: [fixed],
    severity: { label: "high" },
    exploited: false,
    published_at: "2026-10-20T00:00:00Z",
    modified_at: "2026-10-20T00:00:00Z",
    summary: "Synthetic vendor priority test.",
    action: `Upgrade to ${fixed} or later.`,
    references: [`https://example.com/${source}/${sourceId}`],
    sources: [{ source, source_id: sourceId, url: `https://example.com/${source}/${sourceId}` }],
  };
}

async function stored(cve: string): Promise<{ n: number; doc: AdvisoryInput }> {
  const { results } = await env.DB.prepare("SELECT doc_json FROM advisories WHERE cve_primary = ?").bind(cve).all<{ doc_json: string }>();
  return { n: results.length, doc: JSON.parse(results[0].doc_json) };
}

describe("vendor merge priority", () => {
  it("vendor arriving after cvelist takes affected and fixed_versions", async () => {
    const cve = newCve();
    await upsertAdvisory(env.DB, doc("cvelist", cve, cve, "7.4.9"), { source: "cvelist", source_id: cve });
    const sid = `${cve}|fortinet:fortios`;
    await upsertAdvisory(env.DB, doc("vendor-fortinet", sid, cve, "7.4.3"), { source: "vendor-fortinet", source_id: sid });
    const s = await stored(cve);
    expect(s.n).toBe(1);
    expect(s.doc.fixed_versions).toEqual(["7.4.3"]);
    expect(s.doc.affected).toEqual([{ introduced: "0", fixed: "7.4.3" }]);
    expect(s.doc.sources.map((x) => x.source)).toEqual(["cvelist", "vendor-fortinet"]);
  });

  it("cvelist arriving after the vendor keeps the vendor's affected and fixed_versions", async () => {
    const cve = newCve();
    const sid = `${cve}|fortinet:fortios`;
    await upsertAdvisory(env.DB, doc("vendor-fortinet", sid, cve, "7.4.3"), { source: "vendor-fortinet", source_id: sid });
    await upsertAdvisory(env.DB, doc("cvelist", cve, cve, "7.4.9"), { source: "cvelist", source_id: cve });
    const s = await stored(cve);
    expect(s.n).toBe(1);
    expect(s.doc.fixed_versions).toEqual(["7.4.3"]);
    expect(s.doc.affected).toEqual([{ introduced: "0", fixed: "7.4.3" }]);
  });
});
