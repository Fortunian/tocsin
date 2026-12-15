import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AdvisoryInput } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";

// TCS-129 r2: nvd-cpe ranges survive a creator update, and a narrowed NVD
// range replaces the old one instead of a union that only grows.

let seq = 0;
const newCve = () => `CVE-2098-${String(Date.now() % 1_000_000).padStart(6, "0")}${++seq}`;

function doc(source: string, sourceId: string, cve: string, affected: AdvisoryInput["affected"], summary = "Synthetic nvd-cpe range test."): AdvisoryInput {
  const fixed = [...new Set(affected.map((x) => x.fixed).filter((f): f is string => f !== undefined))].sort();
  return {
    cve_ids: [cve],
    ecosystem: "product",
    component: "nginx:nginx",
    affected,
    fixed_versions: fixed,
    severity: { label: "high" },
    exploited: false,
    published_at: "2026-12-01T00:00:00Z",
    modified_at: "2026-12-01T00:00:00Z",
    summary,
    action: "Upgrade nginx:nginx.",
    references: [`https://example.com/${source}/${encodeURIComponent(sourceId)}`],
    sources: [{ source, source_id: sourceId, url: `https://example.com/${source}/${encodeURIComponent(sourceId)}` }],
  };
}

async function stored(cve: string): Promise<{ affected: unknown[]; fixed_versions: string[]; summary: string }> {
  const row = await env.DB.prepare("SELECT doc_json FROM advisories WHERE cve_primary = ?").bind(cve).first<{ doc_json: string }>();
  return JSON.parse(row!.doc_json);
}

describe("upsertAdvisory: nvd-cpe ranges per source", () => {
  it("keeps the NVD ranges when the creator updates", async () => {
    const cve = newCve();
    const nvdId = `${cve}|nginx:nginx`;
    await upsertAdvisory(env.DB, doc("cvelist", cve, cve, [{ introduced: "0", fixed: "1.20.1" }]), { source: "cvelist", source_id: cve });
    await upsertAdvisory(env.DB, doc("nvd-cpe", nvdId, cve, [{ introduced: "0.6.18", fixed: "1.21.0" }]), { source: "nvd-cpe", source_id: nvdId });
    expect(await upsertAdvisory(env.DB, doc("cvelist", cve, cve, [{ introduced: "0", fixed: "1.20.2" }], "Updated."), { source: "cvelist", source_id: cve })).toBe("updated");
    const d = await stored(cve);
    expect(d.summary).toBe("Updated.");
    expect(d.affected).toEqual([{ introduced: "0", fixed: "1.20.2" }, { introduced: "0.6.18", fixed: "1.21.0" }]);
    expect(d.fixed_versions).toEqual(["1.20.2", "1.21.0"]);
  });

  it("replaces a narrowed NVD range instead of keeping the old one", async () => {
    const cve = newCve();
    const nvdId = `${cve}|nginx:nginx`;
    await upsertAdvisory(env.DB, doc("cvelist", cve, cve, [{ introduced: "0", fixed: "1.20.1" }]), { source: "cvelist", source_id: cve });
    await upsertAdvisory(env.DB, doc("nvd-cpe", nvdId, cve, [{ introduced: "0.6.18", fixed: "1.21.0" }]), { source: "nvd-cpe", source_id: nvdId });
    expect(await upsertAdvisory(env.DB, doc("nvd-cpe", nvdId, cve, [{ introduced: "1.0.0", fixed: "1.20.9" }]), { source: "nvd-cpe", source_id: nvdId })).toBe("updated");
    const d = await stored(cve);
    expect(d.affected).toEqual([{ introduced: "0", fixed: "1.20.1" }, { introduced: "1.0.0", fixed: "1.20.9" }]);
    expect(d.fixed_versions).toEqual(["1.20.1", "1.20.9"]);
  });
});
