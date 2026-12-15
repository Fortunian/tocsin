import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { NAMED_COMPARATORS } from "../../src/check/match/index";
import { CVELIST_CURSOR_KEY, type CvelistCursor } from "../../src/ingest/cvelist";
import { FREE_TEXT_ACTION, normalizeCveRecord, rangesOfUnaffected, rangesOfVersion, recordKeys, type ResolvedProduct } from "../../src/ingest/cvelist-normalize";
import { PRODUCT_SQL } from "../../src/ingest/product-catalog";
import { defaultRegistry, runIngesters, type SourceOutcome } from "../../src/ingest/registry";
import type { Advisory } from "../../src/schema/advisory";
import { commitUrl, createCvelistFake, HOSTS, listUrl, MIDDLE, NEWEST, OLDEST, rawUrl, RECORDS, standardRoutes, type CvelistRoutes } from "./cvelist-fake.tcs-124";
import type { GhFake } from "./github-fake.tcs-41";

// TCS-124 T4: the cvelist source, through the production entry
// runIngesters(env, defaultRegistry, ...) with only cvelist enabled. Every
// upstream answer comes from the real fixtures of tests/fixtures/cvelist/
// through a fake that throws on any unknown URL (0 network calls).
const SOURCE = "cvelist";
const NOW = new Date("2026-12-15T04:00:00Z");
const NO_SEEDS = { seed_cve_ids: [] as string[] };

let fetchSpy: MockInstance;
let fake: GhFake;
// The requests of the current test (reset in beforeEach).
const allUrls: string[] = [];

beforeAll(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((() => {
    throw new Error("real network call in a cvelist test");
  }) as never);
});
afterAll(() => fetchSpy.mockRestore());

function useFake(routes: CvelistRoutes): void {
  fake = createCvelistFake(routes);
  fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    allUrls.push(url);
    return fake.fetch(input, init);
  }) as never);
}

let seededConfig: string;

async function runCvelist(config: Record<string, unknown> = NO_SEEDS): Promise<SourceOutcome> {
  await env.DB.prepare("UPDATE sources SET enabled = CASE WHEN id = ? THEN 1 ELSE 0 END").bind(SOURCE).run();
  await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = ?").bind(JSON.stringify({ ...JSON.parse(seededConfig), ...config }), SOURCE).run();
  try {
    const out = await runIngesters(env, defaultRegistry, () => NOW);
    expect(out.map((o) => o.source)).toEqual([SOURCE]);
    return out[0];
  } finally {
    await env.DB.prepare("UPDATE sources SET enabled = 1, config_json = CASE WHEN id = ? THEN ? ELSE config_json END").bind(SOURCE, seededConfig).run();
  }
}

const setCursor = (c: CvelistCursor) => env.CURSORS.put(CVELIST_CURSOR_KEY, JSON.stringify(c));
const getCursor = async () => JSON.parse((await env.CURSORS.get(CVELIST_CURSOR_KEY)) ?? "null") as CvelistCursor | null;

type Row = { source_id: string; cve_primary: string; ecosystem: string; component: string; doc_json: string };
async function rows(): Promise<Row[]> {
  const { results } = await env.DB.prepare(
    "SELECT s.source_id, a.cve_primary, a.ecosystem, a.component, a.doc_json FROM advisory_sources s JOIN advisories a ON a.id = s.advisory_id WHERE s.source = ? ORDER BY s.source_id",
  )
    .bind(SOURCE)
    .all<Row>();
  return results;
}
const doc = (r: Row) => JSON.parse(r.doc_json) as Advisory;
const sourceRow = async () =>
  (await env.DB.prepare("SELECT coverage_since, last_warning, last_error FROM sources WHERE id = ?").bind(SOURCE).first<{
    coverage_since: string | null;
    last_warning: string | null;
    last_error: string | null;
  }>())!;

beforeAll(async () => {
  seededConfig = (await env.DB.prepare("SELECT config_json FROM sources WHERE id = ?").bind(SOURCE).first<{ config_json: string }>())!.config_json;
});

beforeEach(async () => {
  const ids = "SELECT advisory_id FROM advisory_sources WHERE source = 'cvelist'";
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM advisory_cves WHERE advisory_id IN (${ids})`),
    env.DB.prepare(`DELETE FROM advisories WHERE id IN (${ids})`),
    env.DB.prepare("DELETE FROM advisory_sources WHERE source = 'cvelist'"),
    env.DB.prepare("UPDATE sources SET coverage_since = NULL, last_error = NULL, last_warning = NULL WHERE id = 'cvelist'"),
  ]);
  await env.CURSORS.delete(CVELIST_CURSOR_KEY);
  allUrls.length = 0;
});

describe("cvelist registration", () => {
  it("is in defaultRegistry, and the later-wave modules are not", () => {
    expect(Object.keys(defaultRegistry)).toContain("cvelist");
    expect(Object.keys(defaultRegistry)).not.toContain("vendor-fortinet");
  });
});

describe("cvelist through runIngesters", () => {
  // Each test: every request went to api.github.com or raw.githubusercontent.com.
  afterEach(() => {
    expect(allUrls.length).toBeGreaterThan(0);
    expect(allUrls.filter((u) => !HOSTS.has(new URL(u).host))).toEqual([]);
  });

  it("the first run sets the cursor and coverage_since, and reads no history", async () => {
    const first = "https://api.github.com/repos/CVEProject/cvelistV5/commits?per_page=1";
    useFake({ [first]: JSON.stringify([{ sha: NEWEST.sha, commit: { committer: { date: NEWEST.date } } }]) });
    const o = await runCvelist();
    expect(o.status, JSON.stringify(o)).toBe("ok");
    expect(fake.urls()).toEqual([first]);
    expect(await getCursor()).toEqual({ sha: NEWEST.sha, date: NEWEST.date, seeds_done: [] });
    expect((await sourceRow()).coverage_since).toBe(NEWEST.date);
    expect(await rows()).toEqual([]);
  });

  it("a record with 2 catalog products and 1 outside makes exactly 2 rows that share cve_primary; the outside records make none", async () => {
    await setCursor({ sha: OLDEST.sha, date: OLDEST.date });
    useFake(standardRoutes());
    const o = await runCvelist();
    expect(o.status, JSON.stringify(o)).toBe("ok");

    const all = await rows();
    const of7347 = all.filter((r) => r.cve_primary === "CVE-2024-7347");
    expect(of7347.map((r) => r.source_id)).toEqual(["CVE-2024-7347|f5:nginx", "CVE-2024-7347|openssl:openssl"]);
    expect(of7347.every((r) => r.ecosystem === "product")).toBe(true);
    expect(of7347.map((r) => r.component)).toEqual(["f5:nginx", "openssl:openssl"]);
    // ONLYOFFICE, MediaTek and NGINX Plus are not catalog products.
    expect(all.map((r) => r.source_id)).toEqual(["CVE-2021-23017|f5:nginx", "CVE-2024-7347|f5:nginx", "CVE-2024-7347|openssl:openssl"]);
    // The removed file and delta.json are never fetched.
    expect(fake.urls().some((u) => u.includes("CVE-2024-9999") || u.endsWith("delta.json") || u.endsWith("deltaLog.json"))).toBe(false);
    expect(await getCursor()).toEqual({ sha: NEWEST.sha, date: NEWEST.date, seeds_done: [] });
    if (o.status === "ok") expect(o.result).toMatchObject({ fetched: 4, upserted: 3, unchanged: 0, errors: [] });
  });

  it("maps lessThan, changes[] and lessThanOrEqual to OSV ranges, and fixed_versions holds the fixes", async () => {
    await setCursor({ sha: OLDEST.sha, date: OLDEST.date });
    useFake(standardRoutes());
    await runCvelist();
    const byId = Object.fromEntries((await rows()).map((r) => [r.source_id, doc(r)]));

    const nginx = byId["CVE-2024-7347|f5:nginx"];
    // version 1.5.13, lessThan "*", changes 1.26.2 and 1.27.1 unaffected: one
    // fix per release line, so the 1.27 line up to 1.27.1 is affected too.
    expect(nginx.affected).toEqual([
      { introduced: "1.5.13", fixed: "1.26.2" },
      { introduced: "1.27.0", fixed: "1.27.1" },
    ]);
    expect(nginx.fixed_versions).toEqual(["1.26.2", "1.27.1"]);
    expect(nginx.action).toBe("Upgrade nginx to 1.26.2 (1.26.x) or 1.27.1 (1.27.x) or later.");
    // The CNA lists CVSS 3.1 (4.7) and CVSS 4.0 (5.7); 4.0 comes first.
    expect(nginx.severity).toEqual({ score: 5.7, label: "medium" });
    expect(nginx.sources).toEqual([{ source: "cvelist", source_id: "CVE-2024-7347|f5:nginx", url: "https://www.cve.org/CVERecord?id=CVE-2024-7347" }]);
    expect(nginx.published_at).toBe("2024-08-14T14:32:33Z");

    const openssl = byId["CVE-2024-7347|openssl:openssl"];
    expect(openssl.affected).toEqual([
      { introduced: "3.3.0", fixed: "3.3.2" },
      { introduced: "3.2.0", fixed: "3.2.3" },
    ]);
    expect(openssl.fixed_versions).toEqual(["3.3.2", "3.2.3"]);

    expect(rangesOfVersion({ status: "affected", version: "2.4.0", lessThanOrEqual: "2.4.59" })).toEqual({ ranges: [{ introduced: "2.4.0", last_affected: "2.4.59" }], fixed: [] });
    expect(rangesOfVersion({ status: "affected", version: "0", lessThan: "1.2.3" })).toEqual({ ranges: [{ introduced: "0", fixed: "1.2.3" }], fixed: ["1.2.3"] });
    expect(rangesOfVersion({ status: "affected", version: "9.8p1" })).toEqual({ ranges: [{ introduced: "9.8p1", last_affected: "9.8p1" }], fixed: [] });
    expect(rangesOfVersion({ status: "affected", version: "*" })).toEqual({ ranges: [{ introduced: "0" }], fixed: [] });
    expect(
      rangesOfVersion({ status: "affected", version: "1.0", lessThan: "*", changes: [{ at: "1.2", status: "unaffected" }, { at: "1.5", status: "affected" }] }),
    ).toEqual({ ranges: [{ introduced: "1.0", fixed: "1.2" }, { introduced: "1.5" }], fixed: ["1.2"] });
    // Branch fixes: a run of unaffected changes is one fix per line, in any order.
    expect(
      rangesOfVersion({ status: "affected", version: "2.6", lessThan: "*", changes: [{ at: "7.2.6", status: "unaffected" }, { at: "6.2.16", status: "unaffected" }, { at: "7.4.1", status: "unaffected" }] }),
    ).toEqual({
      ranges: [{ introduced: "2.6", fixed: "6.2.16" }, { introduced: "6.3.0", fixed: "7.2.6" }, { introduced: "7.3.0", fixed: "7.4.1" }],
      fixed: ["7.2.6", "6.2.16", "7.4.1"],
    });
    // Lines that cannot be read (two fixes on one line): one range to the highest fix.
    expect(
      rangesOfVersion({ status: "affected", version: "1.0", lessThan: "*", changes: [{ at: "1.2.3", status: "unaffected" }, { at: "1.2.7", status: "unaffected" }] }),
    ).toEqual({ ranges: [{ introduced: "1.0", fixed: "1.2.7" }], fixed: ["1.2.3", "1.2.7"] });
  });

  it("stores the free-text record with its raw bounds, and last_warning names the CVE", async () => {
    await setCursor({ sha: OLDEST.sha, date: OLDEST.date });
    useFake(standardRoutes());
    const o = await runCvelist();
    expect(o.status).toBe("ok");
    const row = (await rows()).find((r) => r.source_id === "CVE-2021-23017|f5:nginx");
    expect(row).toBeDefined();
    const d = doc(row!);
    const text = "Nginx Web Server versions 0.6.18 thru 1.20.0 before 1.20.1, Nginx plus versions R13 thru R23 before R23 P1. Nginx plus version R24 before R24 P1";
    expect(d.affected).toEqual([{ introduced: text, last_affected: text }]);
    expect(d.fixed_versions).toEqual([]);
    expect(d.action).toBe(FREE_TEXT_ACTION);
    expect((await sourceRow()).last_warning).toContain("CVE-2021-23017");
  });

  it("a second run over the same commits makes 0 writes", async () => {
    await setCursor({ sha: OLDEST.sha, date: OLDEST.date });
    useFake(standardRoutes());
    await runCvelist();
    const before = await rows();

    // The next tick: nothing after the cursor.
    useFake({ [listUrl(NEWEST.date)]: JSON.stringify([JSON.parse(JSON.stringify({ sha: NEWEST.sha, commit: { committer: { date: NEWEST.date } } }))]) });
    const next = await runCvelist();
    expect(next.status).toBe("ok");
    if (next.status === "ok") expect(next.result).toMatchObject({ fetched: 0, upserted: 0 });

    // The same commits read again (a lost KV write): every doc is unchanged.
    await setCursor({ sha: OLDEST.sha, date: OLDEST.date });
    useFake(standardRoutes());
    const again = await runCvelist();
    expect(again.status).toBe("ok");
    if (again.status === "ok") expect(again.result).toMatchObject({ fetched: 4, upserted: 0, unchanged: 3 });
    expect(await rows()).toEqual(before);
  });

  it("with the write cap at 1 the run is incomplete; the next run finishes with 0 duplicate rows", async () => {
    await setCursor({ sha: OLDEST.sha, date: OLDEST.date });
    useFake(standardRoutes());
    const capped = await runCvelist({ ...NO_SEEDS, max_writes_per_tick: 1 });
    expect(capped.status, JSON.stringify(capped)).toBe("ok");
    if (capped.status === "ok") expect(capped.result).toMatchObject({ upserted: 1, incomplete: true, deferred: 2 });
    expect((await rows()).length).toBe(1);
    // The cursor stays on OLDEST; MIDDLE is pending at its first record.
    expect(await getCursor()).toEqual({ sha: OLDEST.sha, date: OLDEST.date, seeds_done: [], pending: { sha: MIDDLE.sha, next: 0 } });

    useFake(standardRoutes());
    const done = await runCvelist();
    expect(done.status).toBe("ok");
    if (done.status === "ok") expect(done.result.incomplete).toBeUndefined();
    const all = await rows();
    expect(all.map((r) => r.source_id)).toEqual(["CVE-2021-23017|f5:nginx", "CVE-2024-7347|f5:nginx", "CVE-2024-7347|openssl:openssl"]);
    const { results } = await env.DB.prepare("SELECT COUNT(*) AS n FROM advisories WHERE ecosystem = 'product' AND cve_primary IN ('CVE-2024-7347', 'CVE-2021-23017')").all<{ n: number }>();
    expect(results[0].n).toBe(3);
    expect((await getCursor())?.sha).toBe(NEWEST.sha);
  });

  it("a 403 on a record keeps the cursor and fails the run; the next run resumes at that record", async () => {
    await setCursor({ sha: OLDEST.sha, date: OLDEST.date });
    useFake({ ...standardRoutes(), [rawUrl(MIDDLE.sha, "CVE-2026-152084")]: { status: 403, body: "rate limited" } });
    const o = await runCvelist();
    expect(o.status).toBe("failed");
    if (o.status === "failed") expect(o.error).toContain("GitHub HTTP 403");
    const c = await getCursor();
    expect(c?.sha).toBe(OLDEST.sha);
    expect(c?.pending).toEqual({ sha: MIDDLE.sha, next: 1 });
    // The record before the 403 is stored; the NEWEST commit was not read.
    expect((await rows()).map((r) => r.source_id)).toEqual(["CVE-2024-7347|f5:nginx", "CVE-2024-7347|openssl:openssl"]);
    expect(fake.urls()).not.toContain(commitUrl(NEWEST.sha));
    expect((await sourceRow()).last_error).toContain("403");

    useFake(standardRoutes());
    const next = await runCvelist();
    expect(next.status).toBe("ok");
    expect(fake.urls()).not.toContain(rawUrl(MIDDLE.sha, "CVE-2024-7347"));
    expect((await getCursor())?.sha).toBe(NEWEST.sha);
  });

  it("a cursor sha missing from the list warns and reads every listed commit", async () => {
    const gone = "f".repeat(40);
    await setCursor({ sha: gone, date: OLDEST.date });
    useFake({ ...standardRoutes(), [commitUrl(OLDEST.sha)]: JSON.stringify({ sha: OLDEST.sha, files: [] }) });
    const o = await runCvelist();
    expect(o.status, JSON.stringify(o)).toBe("ok");
    expect(fake.urls()).toContain(commitUrl(OLDEST.sha));
    expect((await sourceRow()).last_warning).toContain(`cursor commit ${gone.slice(0, 10)} is not in the commit list`);
    expect((await getCursor())?.sha).toBe(NEWEST.sha);
  });

  it("fetches a seed id once from main; a seed id already stored makes 0 fetches", async () => {
    await setCursor({ sha: NEWEST.sha, date: NEWEST.date });
    const tick = { [listUrl(NEWEST.date)]: JSON.stringify([{ sha: NEWEST.sha, commit: { committer: { date: NEWEST.date } } }]) };
    useFake({ ...tick, [rawUrl("main", "CVE-2024-7347")]: RECORDS.nginx7347 });
    const o = await runCvelist({ seed_cve_ids: ["CVE-2024-7347"] });
    expect(o.status, JSON.stringify(o)).toBe("ok");
    expect(fake.count(rawUrl("main", "CVE-2024-7347"))).toBe(1);
    // The real record: NGINX Plus is not a catalog product, so 1 row.
    expect((await rows()).map((r) => r.source_id)).toEqual(["CVE-2024-7347|f5:nginx"]);
    expect((await getCursor())?.seeds_done).toEqual(["CVE-2024-7347"]);

    // The KV list is lost: the stored row alone stops the fetch.
    await setCursor({ sha: NEWEST.sha, date: NEWEST.date });
    useFake(tick);
    const again = await runCvelist({ seed_cve_ids: ["CVE-2024-7347"] });
    expect(again.status, JSON.stringify(again)).toBe("ok");
    expect(fake.urls().filter((u) => u.includes("raw.githubusercontent.com"))).toEqual([]);
    expect((await getCursor())?.seeds_done).toEqual(["CVE-2024-7347"]);
  });

});

describe("cvelist resolution table", () => {
  const rec = (affected: unknown[], state = "PUBLISHED") => ({
    cveMetadata: { cveId: "CVE-2099-0001", state, datePublished: "2026-12-01T00:00:00Z", dateUpdated: "2026-12-02T00:00:00Z" },
    containers: { cna: { affected, descriptions: [{ lang: "en", value: "Fixture." }] } },
  });
  const v = [{ status: "affected", version: "1.0", lessThan: "1.2" }];

  async function resolvedFor(record: unknown): Promise<Map<string, ResolvedProduct>> {
    const { results } = await env.DB.prepare(PRODUCT_SQL.resolveAliases).bind(JSON.stringify(recordKeys(record))).all<ResolvedProduct & { alias: string }>();
    return new Map(results.map((r) => [r.alias, r]));
  }
  async function products(affected: unknown[]): Promise<string[]> {
    const r = rec(affected);
    return normalizeCveRecord(r, await resolvedFor(r), (n) => NAMED_COMPARATORS[n]).docs.map((d) => d.doc.component);
  }

  beforeAll(async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES ('tcs124:off', 'Off fixture', 'software', 'dotted', 0, '2026-12-15T00:00:00Z')",
      ),
      env.DB.prepare("INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES ('tcs124:off', 'tcs124:off'), ('offvendor|offproduct', 'tcs124:off')"),
    ]);
  });
  afterAll(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM product_aliases WHERE product_id = 'tcs124:off'"),
      env.DB.prepare("DELETE FROM product_catalog WHERE id = 'tcs124:off'"),
    ]);
  });

  it.each([
    ["the pair F5|NGINX Open Source", { vendor: "F5", product: "NGINX Open Source", versions: v }, "f5:nginx"],
    ["the pair n/a|PostgreSQL", { vendor: "n/a", product: "PostgreSQL", versions: v }, "postgresql:postgresql"],
    ["a CPE that is a catalog id", { vendor: "Some Vendor", product: "openssl", cpes: ["cpe:2.3:a:openssl:openssl:*:*:*:*:*:*:*:*"], versions: v }, "openssl:openssl"],
    ["the pair in another case", { vendor: "f5", product: "nginx open source", versions: v }, "f5:nginx"],
  ])("resolves: %s", async (_name, entry, product) => {
    expect(await products([entry])).toEqual([product]);
  });

  it.each([
    ["Jenkins Project|Jenkins Git Plugin", { vendor: "Jenkins Project", product: "Jenkins Git Plugin", versions: v }],
    ["SomeVendor|Vault (a product name alone)", { vendor: "SomeVendor", product: "Vault", versions: v }],
    ["n/a|nginx-ui", { vendor: "n/a", product: "nginx-ui", versions: v }],
    ["F5|NGINX Plus (no alias)", { vendor: "F5", product: "NGINX Plus", versions: v }],
    ["a disabled catalog row, by pair and by CPE", { vendor: "offvendor", product: "offproduct", cpes: ["cpe:2.3:a:tcs124:off:*:*:*:*:*:*:*:*"], versions: v }],
    ["an entry with status unaffected only", { vendor: "F5", product: "NGINX Open Source", versions: [{ status: "unaffected", version: "1.27.1" }] }],
  ])("does not resolve: %s", async (_name, entry) => {
    expect(await products([entry])).toEqual([]);
  });

  it("a REJECTED record makes no doc", async () => {
    const r = rec([{ vendor: "F5", product: "NGINX Open Source", versions: v }], "REJECTED");
    const n = normalizeCveRecord(r, await resolvedFor(r), (name) => NAMED_COMPARATORS[name]);
    expect(n).toMatchObject({ rejected: true, docs: [] });
  });
});

// Pure mapping, no feed read: outside the describe whose afterEach expects requests.
describe("rangesOfUnaffected (TCS-124 repair)", () => {
  it("defaultStatus affected with only unaffected spans (the Jenkins shape) maps to the gaps between the spans", () => {
    const dotted = NAMED_COMPARATORS.dotted;
    // The versions of the real record tests/fixtures/cvelist/catalog/CVE-2024-23897.json.
    const jenkins = [
      { lessThan: "1.606", status: "unaffected", version: "0" },
      { lessThan: "*", status: "unaffected", version: "2.442" },
      { lessThan: "2.426.*", status: "unaffected", version: "2.426.3" },
      { lessThan: "2.440.*", status: "unaffected", version: "2.440.1" },
    ];
    expect(rangesOfUnaffected(jenkins, dotted)).toEqual({
      ranges: [
        { introduced: "1.606", fixed: "2.426.3" },
        { introduced: "2.427.0", fixed: "2.440.1" },
        { introduced: "2.441.0", fixed: "2.442" },
      ],
      fixed: ["2.426.3", "2.440.1", "2.442"],
    });
    // No span with an open end: the last gap has no upper bound.
    expect(rangesOfUnaffected([{ status: "unaffected", version: "1.0", lessThanOrEqual: "1.4" }], dotted)).toEqual({
      ranges: [{ introduced: "0", fixed: "1.0" }, { introduced: "1.4" }],
      fixed: ["1.0"],
    });
    // A span that cannot be placed keeps its raw bounds (the matcher reports invalid_range).
    expect(rangesOfUnaffected([{ status: "unaffected", version: "n/a", lessThan: "*" }], dotted)).toEqual({
      ranges: [{ introduced: "n/a", fixed: "*" }],
      fixed: [],
    });
  });
});
