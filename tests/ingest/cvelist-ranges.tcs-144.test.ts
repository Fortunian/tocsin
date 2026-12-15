import { describe, expect, it } from "vitest";
import { matchAdvisory } from "../../src/check/match/index";
import { docsOf, rangesOf } from "../../src/ingest/cvelist";
import type { Advisory } from "../../src/schema/advisory";
import curl from "../fixtures/cvelist/CVE-2023-38545.json";
import openssl from "../fixtures/cvelist/CVE-2023-2650.json";

// TCS-144 items 2 and 3: an empty range (introduced not below fixed) or a
// bound the product comparator cannot read is never stored as a range. The
// advisory becomes "check the advisory", so a vulnerable version never reads clean.

const RESOLVED = new Map([
  ["curl|curl", { id: "curl:curl", comparator: "dotted" }],
  ["openssl|openssl", { id: "openssl:openssl", comparator: "dotted" }],
]);

function advisoryOf(record: unknown): Advisory {
  const docs = docsOf(record, RESOLVED, []);
  expect(docs).toHaveLength(1);
  return { id: "tcs144_fixture", ...docs[0].doc } as Advisory;
}

const dep = (name: string, version: string) => ({ ecosystem: "product", name, version, comparator: "dotted" });
const notClean = (r: { affected: boolean; skipped?: string }) => r.affected || r.skipped === "check_advisory";

describe("item 2: empty ranges", () => {
  it("curl 8.3.0 against CVE-2023-38545 is affected or check_advisory, never clean", () => {
    const r = matchAdvisory(dep("curl:curl", "8.3.0"), advisoryOf(curl));
    expect(notClean(r)).toBe(true);
  });

  it("OpenSSL 3.1.0 against CVE-2023-2650 is affected or check_advisory, never clean", () => {
    const r = matchAdvisory(dep("openssl:openssl", "3.1.0"), advisoryOf(openssl));
    expect(notClean(r)).toBe(true);
  });

  it("an inverted last_affected range is not a range", () => {
    expect(rangesOf([{ status: "affected", version: "2.0.0", lessThanOrEqual: "1.0.0" }])).toBeNull();
  });

  it("a valid range is still a range", () => {
    expect(rangesOf([{ status: "affected", version: "1.0.0", lessThan: "2.0.0" }])).toEqual([{ introduced: "1.0.0", fixed: "2.0.0" }]);
  });
});

describe("item 3: bounds the comparator cannot read", () => {
  const synthetic = (lessThan: string) => ({
    cveMetadata: { cveId: "CVE-2026-914401", datePublished: "2026-01-01T00:00:00Z" },
    containers: { cna: { descriptions: [{ lang: "en", value: "x" }], affected: [{ vendor: "curl", product: "curl", versions: [{ status: "affected", version: "1.0.0", lessThan }] }] } },
  });

  it("a bound 13.x gives check_advisory", () => {
    const a = advisoryOf(synthetic("13.x"));
    expect(a.affected).toEqual([]);
    expect(matchAdvisory(dep("curl:curl", "12.0.0"), a)).toEqual({ affected: false, skipped: "check_advisory" });
  });

  it("a bound 1.22.0-0 gives check_advisory", () => {
    expect(advisoryOf(synthetic("1.22.0-0")).affected).toEqual([]);
  });

  it("a readable bound keeps its range", () => {
    expect(advisoryOf(synthetic("2.0.0")).affected).toEqual([{ introduced: "1.0.0", fixed: "2.0.0" }]);
  });
});
