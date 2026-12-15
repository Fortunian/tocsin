import { describe, expect, it } from "vitest";
import type { AffectedItem } from "../../src/check/run";
import { renderAlertEmail, type AlertEmailInput } from "../../src/mail/alert-text";
import type { Advisory, SeverityLabel } from "../../src/schema/advisory";
import type { WatchlistFilter } from "../../src/watchlists/filter";
import nodeFixture from "../fixtures/advisory/valid.json";

// TCS-126: the alert mail text (src/mail/alert-text.ts). Pure, deterministic,
// no LLM. Every value comes from the stored advisory or affected_json.

const EMPTY: WatchlistFilter = { ecosystems: [], components: [], runtimes: {}, min_severity: null, exploited_only: false };

function adv(id: string, o: { ecosystem?: string; component?: string; label?: SeverityLabel; score?: number; exploited?: boolean; fixed?: string[]; url?: string }): Advisory {
  const d = structuredClone(nodeFixture) as Advisory;
  d.id = id;
  d.ecosystem = o.ecosystem ?? "npm";
  d.component = o.component ?? "left-pad";
  d.severity = o.score === undefined ? { label: o.label ?? "high" } : { score: o.score, label: o.label ?? "high" };
  d.exploited = o.exploited ?? false;
  d.fixed_versions = o.fixed ?? ["1.3.0"];
  d.sources = [{ source: "osv", source_id: id, url: o.url ?? `https://osv.dev/vulnerability/${id}` }];
  return d;
}

function input(items: AlertEmailInput["items"], o: Partial<AlertEmailInput["list"]> = {}): AlertEmailInput {
  return {
    list: { id: "wl_text126", name: "prod api", filter: EMPTY, ...o },
    items,
    baseUrl: "https://tocsin.sh",
    unsubscribeToken: "v1.abc123",
  };
}

describe("renderAlertEmail", () => {
  it("subject has the count and the worst severity; blocks sort worst first", () => {
    const out = renderAlertEmail(
      input([
        { doc: adv("TCS_M", { component: "b-pkg", label: "medium" }), affected: null },
        { doc: adv("TCS_Z", { component: "a-pkg", label: "critical", score: 9.8, exploited: true }), affected: null },
        { doc: adv("TCS_A", { component: "c-pkg", label: "low" }), affected: null },
      ]),
    );
    expect(out.subject).toBe('Tocsin: 3 new advisories for "prod api", worst: critical');
    const a = out.text.indexOf("npm/a-pkg");
    const b = out.text.indexOf("npm/b-pkg");
    const c = out.text.indexOf("npm/c-pkg");
    expect(a).toBeGreaterThan(-1);
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
  });

  it("one advisory: singular subject", () => {
    const out = renderAlertEmail(input([{ doc: adv("TCS_ONE", { label: "unknown" }), affected: null }]));
    expect(out.subject).toBe('Tocsin: 1 new advisory for "prod api", worst: unknown');
  });

  it("each block has the package, your version, fixed in, severity, exploited and the source link", () => {
    const out = renderAlertEmail(input([{ doc: adv("TCS_F1", { component: "lodash", label: "critical", score: 9.8, exploited: true, fixed: ["4.17.21", "3.10.2"] }), affected: null }]));
    expect(out.text).toContain("npm/lodash");
    expect(out.text).toContain("your version: not given");
    expect(out.text).toContain("fixed in: 4.17.21, 3.10.2");
    expect(out.text).toContain("severity: critical (9.8)");
    expect(out.text).toContain("exploited: yes");
    expect(out.text).toContain("source: https://osv.dev/vulnerability/TCS_F1");
    expect(out.text).toContain("advisory: https://tocsin.sh/advisories/TCS_F1");
  });

  it("a filter list with a runtime version shows that version; no fixed version says so", () => {
    const out = renderAlertEmail(
      input([{ doc: adv("TCS_RT", { ecosystem: "node", component: "node", fixed: [] }), affected: null }], { filter: { ...EMPTY, runtimes: { node: "20.11.0" } } }),
    );
    expect(out.text).toContain("node/node");
    expect(out.text).toContain("your version: 20.11.0");
    expect(out.text).toContain("fixed in: no fixed version listed");
    expect(out.text).toContain("exploited: no");
  });

  it("a lockfile list shows the dependency, the user's version and fixed_in from affected_json", () => {
    const doc = adv("TCS_LK", { component: "minimist", fixed: ["9.9.9"] });
    const affected: AffectedItem[] = [
      {
        dependency: { ecosystem: "npm", name: "minimist", version: "1.2.5" },
        advisory_id: "TCS_LK",
        cve_ids: [],
        severity: doc.severity,
        exploited: false,
        fixed_in: "1.2.6",
        action: "Upgrade minimist.",
        url: "https://tocsin.sh/advisories/TCS_LK",
      },
    ];
    const out = renderAlertEmail(input([{ doc, affected }]));
    expect(out.text).toContain("npm/minimist");
    expect(out.text).toContain("your version: 1.2.5");
    expect(out.text).toContain("fixed in: 1.2.6");
    expect(out.text).not.toContain("fixed in: 9.9.9");
  });

  it("the footer names the list and carries the unsubscribe link", () => {
    const out = renderAlertEmail(input([{ doc: adv("TCS_FT", {}), affected: null }]));
    expect(out.text).toContain('"prod api" (wl_text126)');
    expect(out.text).toContain("Stop these emails: https://tocsin.sh/v1/unsubscribe?list=wl_text126&token=v1.abc123");
  });

  it("the same input renders the same bytes twice", () => {
    const items = [
      { doc: adv("TCS_D2", { label: "high" }), affected: null },
      { doc: adv("TCS_D1", { label: "high" }), affected: null },
    ];
    const one = renderAlertEmail(input(items));
    const two = renderAlertEmail(input([...items].reverse()));
    expect(two).toEqual(one);
    // Same severity: advisory id order.
    expect(one.text.indexOf("TCS_D1")).toBeLessThan(one.text.indexOf("TCS_D2"));
  });

  it("a list name with a line break cannot add a mail header line", () => {
    const out = renderAlertEmail(input([{ doc: adv("TCS_NL", {}), affected: null }], { name: "x\r\nBcc: evil@example.test" }));
    expect(out.subject).not.toMatch(/[\r\n]/);
    expect(out.subject).toBe('Tocsin: 1 new advisory for "x Bcc: evil@example.test", worst: high');
  });
});
