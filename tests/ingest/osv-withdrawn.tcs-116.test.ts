import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { matchAdvisory } from "../../src/check/match";
import { DEFAULT_ECOSYSTEMS, normalizeOsv, osv, readConfig, type OsvVuln } from "../../src/ingest/osv";
import { REFETCH_DONE_KEY, STORED_OSV_KEYS_SQL, withdrawnDoc } from "../../src/ingest/osv-withdrawn";
import type { IngestContext } from "../../src/ingest/types";
import { validateAdvisory, type Advisory } from "../../src/schema/advisory";
import fixture from "../fixtures/osv/withdrawn.tcs-116.assumed.json";
import { createOsvFake, FAKE_API_BASE, FAKE_CSV_BASE, type FakeRecord, type OsvFakeOptions } from "./osv-fake";

// TCS-116: OSV withdrew GHSA-fc5q-39xc-vjpf (picomatch) on 2026-11-18, and the
// OSV cron kept it live, so every picomatch version was reported as affected.
//
// Fixture tests/fixtures/osv/withdrawn.tcs-116.assumed.json: api.osv.dev did not
// answer from the build box on 2026-12-12 (egress proxy, HTTP 403). The planner
// read these fields from https://api.osv.dev/v1/vulns/GHSA-fc5q-39xc-vjpf on
// 2026-12-11: id, modified 2026-11-19T16:15:03.414400251Z, published
// 2026-10-19T18:32:12Z, withdrawn 2026-11-18T15:38:56Z, aliases [CVE-2026-112366],
// a summary that starts "Withdrawn Advisory:", and the npm picomatch range
// introduced 0 / last_affected 4.0.7. The rest of the record (summary tail,
// details, severity vector, references) is hand-built and marked `assumed`.
//
// Each test uses its own record ids (GHSA-tcs116-<tag>) and CVEs, so tests
// never share advisory rows.

const CURSOR_KEY = "cursor:osv";
const REAL = fixture as unknown as OsvVuln;

function live(v: OsvVuln, modified: string): OsvVuln {
  const { withdrawn: _w, ...rest } = v;
  return { ...rest, modified };
}

function record(tag: string, cve: string, opts: { withdrawn?: string; modified?: string } = {}): OsvVuln {
  const pkg = `pkg-tcs116-${tag}`;
  return {
    id: `GHSA-tcs116-${tag}`,
    modified: opts.modified ?? "2026-11-01T00:00:00Z",
    published: "2026-10-01T00:00:00Z",
    ...(opts.withdrawn !== undefined ? { withdrawn: opts.withdrawn } : {}),
    aliases: [cve],
    summary: `Issue in ${pkg}`,
    affected: [{ package: { ecosystem: "npm", name: pkg }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "2.0.0" }] }] }],
    references: [{ type: "WEB", url: `https://example.com/${pkg}` }],
  };
}

function countingKv(): { kv: KVNamespace; gets: string[] } {
  const gets: string[] = [];
  const real = env.CURSORS;
  const kv = {
    get: (key: string, ...rest: unknown[]) => {
      gets.push(key);
      return (real.get as (...a: unknown[]) => unknown)(key, ...rest);
    },
    put: (...a: Parameters<KVNamespace["put"]>) => real.put(...a),
    delete: (...a: Parameters<KVNamespace["delete"]>) => real.delete(...a),
    list: (...a: Parameters<KVNamespace["list"]>) => real.list(...a),
  } as unknown as KVNamespace;
  return { kv, gets };
}

function countingDb(): { db: D1Database; sql: string[] } {
  const sql: string[] = [];
  const real = env.DB;
  const db = {
    prepare(q: string) {
      sql.push(q);
      return real.prepare(q);
    },
    batch(stmts: D1PreparedStatement[]) {
      return real.batch(stmts);
    },
  } as unknown as D1Database;
  return { db, sql };
}

interface Tick {
  ctx: IngestContext;
  vulnCalls: () => string[];
  kvGets: string[];
  sql: string[];
}

function tick(records: OsvVuln[], config: Record<string, unknown> = {}, fakeOpts: OsvFakeOptions = {}): Tick {
  const fake = createOsvFake(records as unknown as FakeRecord[], fakeOpts);
  const { kv, gets } = countingKv();
  const { db, sql } = countingDb();
  return {
    ctx: {
      env: { ...env, DB: db, CURSORS: kv },
      source: { id: "osv", kind: "osv", config: { csv_base: FAKE_CSV_BASE, api_base: FAKE_API_BASE, ...config } },
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: fake.fetch,
    },
    vulnCalls: fake.vulnCalls,
    kvGets: gets,
    sql,
  };
}

async function storedDoc(sourceId: string): Promise<Advisory | null> {
  const row = await env.DB.prepare(
    "SELECT a.doc_json FROM advisory_sources s JOIN advisories a ON a.id = s.advisory_id WHERE s.source = 'osv' AND s.source_id = ?",
  )
    .bind(sourceId)
    .first<{ doc_json: string }>();
  return row ? (JSON.parse(row.doc_json) as Advisory) : null;
}

async function checkPicomatch(ip: string): Promise<{ affected: { dependency: { name: string }; url: string }[] }> {
  const lock = {
    name: "tcs116-fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: "tcs116-fixture", version: "1.0.0", dependencies: { picomatch: "^4.0.7" } }, "node_modules/picomatch": { version: "4.0.7" } },
  };
  const form = new FormData();
  form.append("package-lock.json", new File([JSON.stringify(lock)], "package-lock.json", { type: "application/json" }));
  const res = await exports.default.fetch("https://tocsin.test/v1/check", { method: "POST", headers: { "CF-Connecting-IP": ip }, body: form });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as { affected: { dependency: { name: string }; url: string }[] };
}

let fetchSpy: MockInstance;
beforeAll(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterAll(() => {
  // Every OSV read goes through the fake: 0 real network calls.
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  fetchSpy.mockRestore();
});
beforeEach(async () => {
  await env.CURSORS.put(CURSOR_KEY, "2000-01-01T00:00:00Z");
  await env.CURSORS.delete(REFETCH_DONE_KEY);
});

describe("normalizeOsv on a withdrawn record (TCS-116)", () => {
  it("the recorded GHSA-fc5q-39xc-vjpf: no range, no fix, a withdrawn action and summary", () => {
    const norm = normalizeOsv(REAL, DEFAULT_ECOSYSTEMS);
    expect(norm.ok).toBe(true);
    if (!norm.ok) return;
    expect(norm.withdrawn).toBe(true);
    expect(norm.docs).toHaveLength(1);
    const doc = norm.doc;
    expect(doc.component).toBe("picomatch");
    expect(doc.affected).toEqual([]);
    expect(doc.fixed_versions).toEqual([]);
    expect(doc.action).toBe("Withdrawn by OSV on 2026-11-18. No action needed.");
    expect(doc.summary.startsWith("Withdrawn: ")).toBe(true);
    expect(doc.summary.length).toBeLessThanOrEqual(200);
    expect(doc.references).toContain("https://osv.dev/vulnerability/GHSA-fc5q-39xc-vjpf");
    expect(doc.sources).toEqual([{ source: "osv", source_id: "GHSA-fc5q-39xc-vjpf", url: "https://osv.dev/vulnerability/GHSA-fc5q-39xc-vjpf" }]);
    expect(doc.modified_at).toBe("2026-11-19T16:15:03.414400251Z");
    expect(validateAdvisory({ ...doc, id: "tcs_01JTCS116000000000000000AA" }).ok).toBe(true);
  });

  it("the same record without `withdrawn` normalizes as before (last_affected 4.0.7)", () => {
    const norm = normalizeOsv(live(REAL, REAL.modified), DEFAULT_ECOSYSTEMS);
    expect(norm.ok).toBe(true);
    if (!norm.ok) return;
    expect(norm.withdrawn).toBeUndefined();
    expect(norm.doc.affected).toEqual([{ introduced: "0", last_affected: "4.0.7" }]);
    expect(norm.doc.action).not.toMatch(/Withdrawn/);
  });

  // Invariant (c): only a non-empty, parseable `withdrawn` string decides.
  it.each([
    ["no withdrawn key", undefined],
    ["withdrawn: empty string", ""],
    ["withdrawn: null", null],
  ])("%s: not withdrawn", (_name, value) => {
    const v: Record<string, unknown> = { ...record("neg", "CVE-2026-1160001") };
    if (value !== undefined) v.withdrawn = value;
    const norm = normalizeOsv(v as unknown as OsvVuln, DEFAULT_ECOSYSTEMS);
    expect(norm.ok).toBe(true);
    if (!norm.ok) return;
    expect(norm.withdrawn).toBeUndefined();
    expect(norm.doc.affected).toEqual([{ introduced: "0", fixed: "2.0.0" }]);
  });

  it("a live record whose summary says 'Withdrawn Advisory' is not withdrawn", () => {
    const norm = normalizeOsv({ ...record("text", "CVE-2026-1160002"), summary: "Withdrawn Advisory: this text alone decides nothing" }, DEFAULT_ECOSYSTEMS);
    expect(norm.ok).toBe(true);
    if (!norm.ok) return;
    expect(norm.withdrawn).toBeUndefined();
    expect(norm.doc.affected).toEqual([{ introduced: "0", fixed: "2.0.0" }]);
  });

  it("an unparseable withdrawn value is an error, not a rewrite", () => {
    expect(normalizeOsv(record("bad", "CVE-2026-1160003", { withdrawn: "not a date" }), DEFAULT_ECOSYSTEMS)).toEqual({
      ok: false,
      reason: "unparseable withdrawn timestamp",
    });
  });

  it("a withdrawn record with two enabled packages rewrites both docs", () => {
    const v = record("two", "CVE-2026-1160004", { withdrawn: "2026-11-20T01:02:03Z" });
    v.affected = [
      ...(v.affected ?? []),
      { package: { ecosystem: "PyPI", name: "pkg-tcs116-two-py" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "3.0" }] }] },
    ];
    const norm = normalizeOsv(v, DEFAULT_ECOSYSTEMS);
    expect(norm.ok).toBe(true);
    if (!norm.ok) return;
    expect(norm.docs.map((d) => [d.doc.ecosystem, d.doc.affected, d.doc.action])).toEqual([
      ["npm", [], "Withdrawn by OSV on 2026-11-20. No action needed."],
      ["PyPI", [], "Withdrawn by OSV on 2026-11-20. No action needed."],
    ]);
  });

  it("matchAdvisory: picomatch 4.0.7 is not affected by the withdrawn doc, and is by the live one", () => {
    const w = normalizeOsv(REAL, DEFAULT_ECOSYSTEMS);
    const l = normalizeOsv(live(REAL, REAL.modified), DEFAULT_ECOSYSTEMS);
    if (!w.ok || !l.ok) throw new Error("fixture does not normalize");
    const dep = { ecosystem: "npm", name: "picomatch", version: "4.0.7" };
    expect(matchAdvisory(dep, { ...w.doc, id: "tcs_w" })).toEqual({ affected: false });
    expect(matchAdvisory(dep, { ...l.doc, id: "tcs_l" }).affected).toBe(true);
    expect(withdrawnDoc(l.doc, "2026-11-18T15:38:56Z").affected).toEqual([]);
  });
});

describe("osv.run with a withdrawn record (TCS-116)", () => {
  it("tick 1 stores the live record; tick 2 (withdrawn) rewrites the same row; POST /v1/check reports picomatch clean", async () => {
    const t1 = tick([live(REAL, "2026-10-19T18:32:12Z")]);
    expect(await osv.run(t1.ctx)).toMatchObject({ fetched: 1, upserted: 1, errors: [] });
    // A page with no withdrawn record makes 0 extra reads.
    expect(t1.sql.filter((q) => q === STORED_OSV_KEYS_SQL)).toHaveLength(0);
    const before = await storedDoc(REAL.id);
    expect(before?.affected).toEqual([{ introduced: "0", last_affected: "4.0.7" }]);
    const hit = await checkPicomatch("192.0.2.161");
    expect(hit.affected.map((a) => a.url)).toEqual(["https://osv.dev/vulnerability/GHSA-fc5q-39xc-vjpf"]);

    await env.CURSORS.put(CURSOR_KEY, "2026-10-19T18:32:12Z");
    const t2 = tick([REAL]);
    expect(await osv.run(t2.ctx)).toMatchObject({ fetched: 1, upserted: 1, errors: [] });
    expect(t2.sql.filter((q) => q === STORED_OSV_KEYS_SQL)).toHaveLength(1);
    const after = await storedDoc(REAL.id);
    expect(after?.id).toBe(before?.id);
    expect(after?.affected).toEqual([]);
    expect(after?.action).toBe("Withdrawn by OSV on 2026-11-18. No action needed.");
    expect(await env.CURSORS.get(CURSOR_KEY)).toBe(REAL.modified);
    const clean = await checkPicomatch("192.0.2.162");
    expect(clean.affected).toEqual([]);
  });

  it("a withdrawn record that is not stored creates no row", async () => {
    const v = record("unstored", "CVE-2026-1160010", { withdrawn: "2026-11-18T00:00:00Z" });
    const t = tick([v]);
    expect(await osv.run(t.ctx)).toMatchObject({ fetched: 1, upserted: 0, unchanged: 1, errors: [] });
    expect(await storedDoc(v.id)).toBeNull();
  });
});

describe("refetch_ids: one re-read of a listed id (TCS-116)", () => {
  const PAST = "2030-01-01T00:00:00Z";

  async function seedLive(v: OsvVuln): Promise<void> {
    const t = tick([live(v, "2026-10-01T00:00:00Z")]);
    expect((await osv.run(t.ctx)).errors).toEqual([]);
    expect((await storedDoc(v.id))?.affected).not.toEqual([]);
    // The cursor is past the record: no CSV page lists it again.
    await env.CURSORS.put(CURSOR_KEY, PAST);
  }

  it("tick 1 fetches the id once and rewrites the row, cursor unchanged; tick 2 makes 0 fetches; a changed list fetches again", async () => {
    const v = record("rf1", "CVE-2026-1160020", { withdrawn: "2026-11-18T00:00:00Z", modified: "2026-11-19T00:00:00Z" });
    await seedLive(v);
    const cfg = { refetch_ids: [v.id] };

    const t1 = tick([v], cfg);
    expect(await osv.run(t1.ctx)).toMatchObject({ fetched: 1, upserted: 1, errors: [] });
    expect(t1.vulnCalls()).toEqual([`${FAKE_API_BASE}/v1/vulns/${v.id}`]);
    expect((await storedDoc(v.id))?.affected).toEqual([]);
    expect(await env.CURSORS.get(CURSOR_KEY)).toBe(PAST);
    expect(await env.CURSORS.get(REFETCH_DONE_KEY)).toBe(JSON.stringify([v.id]));

    const t2 = tick([v], cfg);
    expect(await osv.run(t2.ctx)).toMatchObject({ fetched: 0, upserted: 0, errors: [] });
    expect(t2.vulnCalls()).toEqual([]);

    const other = record("rf1b", "CVE-2026-1160021", { withdrawn: "2026-11-18T00:00:00Z" });
    const t3 = tick([v, other], { refetch_ids: [other.id, v.id] });
    // v is unchanged; other is withdrawn and not stored, so it is not written.
    expect(await osv.run(t3.ctx)).toMatchObject({ fetched: 2, upserted: 0, unchanged: 2, errors: [] });
    expect(t3.vulnCalls()).toHaveLength(2);
    expect(await storedDoc(other.id)).toBeNull();
    expect(await env.CURSORS.get(REFETCH_DONE_KEY)).toBe(JSON.stringify([v.id, other.id].sort()));
  });

  it("an HTTP 500 leaves the marker unset and the row live; the next tick tries again", async () => {
    const v = record("rf500", "CVE-2026-1160030", { withdrawn: "2026-11-18T00:00:00Z", modified: "2026-11-19T00:00:00Z" });
    await seedLive(v);
    const cfg = { refetch_ids: [v.id] };
    const t1 = tick([v], cfg, { failIds: { [v.id]: 500 } });
    await expect(osv.run(t1.ctx)).rejects.toThrow(/OSV HTTP 500/);
    expect(await env.CURSORS.get(REFETCH_DONE_KEY)).toBeNull();
    expect((await storedDoc(v.id))?.affected).not.toEqual([]);
    expect(await env.CURSORS.get(CURSOR_KEY)).toBe(PAST);

    const t2 = tick([v], cfg);
    expect(await osv.run(t2.ctx)).toMatchObject({ fetched: 1, upserted: 1, errors: [] });
    expect((await storedDoc(v.id))?.affected).toEqual([]);
    expect(await env.CURSORS.get(REFETCH_DONE_KEY)).toBe(JSON.stringify([v.id]));
  });

  it("an HTTP 404 is an error line and the list still completes", async () => {
    const t = tick([], { refetch_ids: ["GHSA-tcs116-gone"] });
    const res = await osv.run(t.ctx);
    expect(res.errors).toEqual(["refetch GHSA-tcs116-gone: not found on OSV (HTTP 404)"]);
    expect(await env.CURSORS.get(REFETCH_DONE_KEY)).toBe(JSON.stringify(["GHSA-tcs116-gone"]));
  });

  it("a list longer than page_size reads page_size ids, gives an error line and writes no marker", async () => {
    const recs = ["rfa", "rfb", "rfc"].map((tag, i) => record(tag, `CVE-2026-116004${i}`, { withdrawn: "2026-11-18T00:00:00Z" }));
    await env.CURSORS.put(CURSOR_KEY, PAST);
    const t = tick(recs, { refetch_ids: recs.map((r) => r.id), page_size: 2 });
    const res = await osv.run(t.ctx);
    expect(t.vulnCalls()).toHaveLength(2);
    expect(res.errors).toEqual(["refetch_ids: 3 ids, more than page_size 2; the rest were not read"]);
    expect(await env.CURSORS.get(REFETCH_DONE_KEY)).toBeNull();
  });

  it("an empty list makes 0 marker reads and 0 fetches", async () => {
    await env.CURSORS.put(CURSOR_KEY, PAST);
    const t = tick([], { refetch_ids: [] });
    expect(await osv.run(t.ctx)).toMatchObject({ fetched: 0, errors: [] });
    expect(t.kvGets).not.toContain(REFETCH_DONE_KEY);
    expect(t.vulnCalls()).toEqual([]);
  });

  it("readConfig: refetch_ids defaults to [] and must be a list of non-empty strings", () => {
    expect(readConfig({}).refetch_ids).toEqual([]);
    expect(readConfig({ refetch_ids: [] }).refetch_ids).toEqual([]);
    expect(readConfig({ refetch_ids: ["GHSA-fc5q-39xc-vjpf"] }).refetch_ids).toEqual(["GHSA-fc5q-39xc-vjpf"]);
    expect(() => readConfig({ refetch_ids: "x" })).toThrow(/refetch_ids must be a list of strings/);
    expect(() => readConfig({ refetch_ids: [""] })).toThrow(/refetch_ids must be a list of strings/);
  });
});

describe("STORED_OSV_KEYS_SQL and migration 0035 (TCS-116)", () => {
  it("EXPLAIN QUERY PLAN at 1,000 seeded rows seeks the advisory_sources primary key", async () => {
    const insA = env.DB.prepare(
      `INSERT INTO advisories (id, ecosystem, component, published_at, modified_at, doc_json)
       VALUES (?, 'npm', ?, '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', '{}')`,
    );
    const insS = env.DB.prepare("INSERT INTO advisory_sources (source, source_id, advisory_id) VALUES ('osv', ?, ?)");
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 1000; i++) {
      const id = `tcs_explain116_${i}`;
      stmts.push(insA.bind(id, `pkg116-${i % 40}`), insS.bind(`EX116-${i}`, id));
    }
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
    const ids = Array.from({ length: 25 }, (_, i) => `EX116-${i * 7}`);
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${STORED_OSV_KEYS_SQL}`).bind(JSON.stringify(ids)).all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("\n");
    expect(plan).toMatch(/SEARCH s USING (COVERING )?INDEX sqlite_autoindex_advisory_sources_1/);
    expect(plan).not.toMatch(/SCAN (s|advisory_sources)\b/);
    const { results: hits } = await env.DB.prepare(STORED_OSV_KEYS_SQL).bind(JSON.stringify([...ids, "EX116-absent"])).all();
    expect(hits).toHaveLength(25);
  });

  it("the setup applied 0035: row osv lists the id, and the other config keys are unchanged", async () => {
    const row = await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'osv'").first<{ config_json: string }>();
    const cfg = JSON.parse(row!.config_json) as Record<string, unknown>;
    expect(cfg.refetch_ids).toEqual(["GHSA-fc5q-39xc-vjpf"]);
    expect(cfg.ecosystems).toEqual(["npm", "PyPI", "Go", "Packagist", "crates.io", "RubyGems", "Maven", "NuGet", "Hex", "Pub", "Alpine", "Debian"]);

    // Applied to a row with other keys (the TCS-110 retry knobs), it keeps them.
    const m = env.TEST_MIGRATIONS.find((x) => x.name === "0035_osv_refetch_withdrawn.sql");
    expect(m, "migrations/0035_osv_refetch_withdrawn.sql").toBeDefined();
    const original = row!.config_json;
    try {
      await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind('{"page_size":10,"d1_retry_attempts":3}').run();
      for (const q of m!.queries) await env.DB.prepare(q).run();
      const again = await env.DB.prepare("SELECT config_json FROM sources WHERE id = 'osv'").first<{ config_json: string }>();
      expect(JSON.parse(again!.config_json)).toEqual({ page_size: 10, d1_retry_attempts: 3, refetch_ids: ["GHSA-fc5q-39xc-vjpf"] });
    } finally {
      await env.DB.prepare("UPDATE sources SET config_json = ? WHERE id = 'osv'").bind(original).run();
    }
  });
});
