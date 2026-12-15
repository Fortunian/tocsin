import { env } from "cloudflare:workers";
import type { AdvisoryInput } from "../../src/ingest/types";
import { upsertAdvisory } from "../../src/ingest/upsert";
import { describe, expect, it } from "vitest";
import { CsafFormatError, docsOfCsaf, indexOf, leavesOf, rangeOf } from "../../src/ingest/csaf";
import fortinet from "../fixtures/vendor-fortinet/fg-ir-24-015.json";

// TCS-128: the shared CSAF reader.
describe("csaf reader", () => {
  it("maps the range forms to OSV ranges", () => {
    expect(rangeOf("vers:fortios/>=7.4.0|<7.4.3")).toEqual([{ introduced: "7.4.0", fixed: "7.4.3" }]);
    expect(rangeOf("vers:fortios/>=7.0.0|<=7.0.15")).toEqual([{ introduced: "7.0.0", last_affected: "7.0.15" }]);
    expect(rangeOf("<11.1.2-h3")).toEqual([{ introduced: "0", fixed: "11.1.2-h3" }]);
    expect(rangeOf(">=11.0.0 <11.0.4-h1")).toEqual([{ introduced: "11.0.0", fixed: "11.0.4-h1" }]);
    expect(rangeOf("17.9.4a")).toEqual([{ introduced: "17.9.4a", last_affected: "17.9.4a" }]);
    expect(rangeOf("all versions before the fix")).toBeNull();
    expect(rangeOf(">=7.0.0")).toBeNull();
  });

  it("a free-text range is stored with affected [] and a warning, never dropped", () => {
    const doc = JSON.parse(JSON.stringify(fortinet));
    doc.product_tree.branches[0].branches[0].branches[0].name = "7.4 all versions";
    const warnings: string[] = [];
    const leaves = leavesOf(doc);
    const out = docsOfCsaf(doc, leaves, new Map([["fortios", "fortinet:fortios"]]), "vendor-fortinet", warnings);
    expect(out).toHaveLength(1);
    expect(out[0].doc.affected).toEqual([]);
    expect(out[0].doc.action).toMatch(/^Check the advisory/);
    expect(warnings.join(" ")).toMatch(/not a version range/);
  });

  it("an unresolved product makes no advisory", () => {
    const leaves = leavesOf(fortinet);
    expect(docsOfCsaf(fortinet, leaves, new Map(), "vendor-fortinet", [])).toEqual([]);
  });

  it("refuses a document that is not CSAF", () => {
    expect(() => leavesOf({ hello: 1 })).toThrow(CsafFormatError);
  });

  it("reads changes.csv in timestamp order", () => {
    expect(indexOf('"b.json","2024-02-01T00:00:00Z"\n"a.json","2024-01-01T00:00:00Z"\nbad\n')).toEqual([
      { path: "a.json", updated: "2024-01-01T00:00:00Z" },
      { path: "b.json", updated: "2024-02-01T00:00:00Z" },
    ]);
  });
});

// TCS-128 T5: a vendor source's affected/fixed_versions take priority over cvelist.
describe("vendor merge priority", () => {
  let n = 0;
  const cveOf = () => `CVE-2098-${String(Date.now() % 1_000_000).padStart(6, "0")}${++n}`;
  function mk(source: string, cve: string, fixed: string): AdvisoryInput {
    return {
      cve_ids: [cve], ecosystem: "product", component: "fortinet:fortios",
      affected: [{ introduced: "0", fixed }], fixed_versions: [fixed],
      severity: { label: "high" }, exploited: false,
      published_at: "2026-12-01T00:00:00Z", modified_at: "2026-12-01T00:00:00Z",
      summary: "Synthetic vendor merge test.", action: `Upgrade to ${fixed}.`,
      references: [`https://example.com/${source}/${cve}`],
      sources: [{ source, source_id: `${cve}|fortinet:fortios`, url: `https://example.com/${source}/${cve}` }],
    };
  }
  const stored = async (cve: string) => {
    const r = await env.DB.prepare("SELECT doc_json FROM advisories WHERE cve_primary = ?").bind(cve).all<{ doc_json: string }>();
    expect(r.results).toHaveLength(1);
    return JSON.parse(r.results[0].doc_json);
  };
  it("vendor after cvelist: vendor fixed versions win", async () => {
    const cve = cveOf();
    await upsertAdvisory(env.DB, mk("cvelist", cve, "7.4.9"), { source: "cvelist", source_id: cve });
    await upsertAdvisory(env.DB, mk("vendor-fortinet", cve, "7.4.3"), { source: "vendor-fortinet", source_id: `${cve}|fortinet:fortios` });
    const d = await stored(cve);
    expect(d.fixed_versions).toEqual(["7.4.3"]);
    expect(d.affected).toEqual([{ introduced: "0", fixed: "7.4.3" }]);
    expect(d.sources[0].source).toBe("cvelist");
  });
  it("cvelist after vendor: vendor fixed versions kept", async () => {
    const cve = cveOf();
    await upsertAdvisory(env.DB, mk("vendor-fortinet", cve, "7.4.3"), { source: "vendor-fortinet", source_id: `${cve}|fortinet:fortios` });
    await upsertAdvisory(env.DB, mk("cvelist", cve, "7.4.9"), { source: "cvelist", source_id: cve });
    const d = await stored(cve);
    expect(d.fixed_versions).toEqual(["7.4.3"]);
    expect(d.sources.map((s: { source: string }) => s.source)).toEqual(["vendor-fortinet", "cvelist"]);
  });
});
