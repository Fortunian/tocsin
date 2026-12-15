import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { NAMED_COMPARATORS } from "../../src/check/match/index";
import { normalizeCveRecord, recordKeys, type ResolvedProduct } from "../../src/ingest/cvelist-normalize";
import { PRODUCT_SQL } from "../../src/ingest/product-catalog";
import { upsertAdvisory } from "../../src/ingest/upsert";
import twoProducts from "../fixtures/cvelist/derived-CVE-2024-7347-plus-openssl.json";
import freeText from "../fixtures/cvelist/CVE-2021-23017.json";
import { seed, idFor } from "../routes/seed.tcs-3";

// TCS-124 T7: POST /v1/check with {ecosystem: "product"} dependencies, through
// the production route (D2). The product advisories are the docs the cvelist
// pipeline makes from the real fixtures (recordKeys -> resolveAliases ->
// normalizeCveRecord -> upsertAdvisory), never hand-written docs (D4).
//
// No full real PostgreSQL record is in tests/fixtures/cvelist (see its
// README), so the affected cases use nginx (by alias) and OpenSSL (by catalog
// id): the 2 catalog products of the derived record.

interface Dep {
  ecosystem: string;
  name: string;
  version: string;
}
interface Answer {
  checked: number;
  affected: { dependency: Dep; advisory_id: string; cve_ids: string[]; fixed_in: string | null; action: string; url: string }[];
  skipped: { dependency?: Dep; reason: string; since?: string | null; advisory_ids?: string[] }[];
  coverage: { ecosystem: string; since: string | null; complete: boolean }[];
}

const CURSOR_START = "2026-12-15T04:00:00Z";
let ip = 0;
const nextIp = () => `198.51.100.${(ip++ % 250) + 1}`;

async function postCheck(dependencies: Dep[]): Promise<Answer> {
  const res = await exports.default.fetch("https://x/v1/check", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
    body: JSON.stringify({ dependencies }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Answer;
}

async function ingest(record: unknown): Promise<string[]> {
  const keys = recordKeys(record);
  const { results } = await env.DB.prepare(PRODUCT_SQL.resolveAliases).bind(JSON.stringify(keys)).all<ResolvedProduct & { alias: string }>();
  const resolved = new Map(results.map((r) => [r.alias, r]));
  const out = normalizeCveRecord(record, resolved, (n) => (Object.hasOwn(NAMED_COMPARATORS, n) ? NAMED_COMPARATORS[n] : undefined));
  const ids: string[] = [];
  for (const d of out.docs) {
    expect(await upsertAdvisory(env.DB, d.doc, d.key)).toBe("inserted");
    const row = await env.DB.prepare("SELECT advisory_id FROM advisory_sources WHERE source = ? AND source_id = ?").bind(d.key.source, d.key.source_id).first<{ advisory_id: string }>();
    ids.push(row!.advisory_id);
  }
  return ids;
}

let nginxId: string;
let opensslId: string;
let freeTextId: string;

beforeAll(async () => {
  // The derived record: nginx and OpenSSL (catalog) plus NGINX Plus (not).
  [nginxId, opensslId] = await ingest(twoProducts);
  [freeTextId] = await ingest(freeText);
  // An npm advisory in the same check (no regression on the other paths).
  await seed([{ id: idFor("PR124", 1), cursor: 12401, ecosystem: "npm", component: "tcs124-npm-fixture" }]);
  await env.DB.prepare("UPDATE sources SET coverage_since = ? WHERE id = 'cvelist'").bind(CURSOR_START).run();
  await env.DB.prepare("UPDATE product_catalog SET enabled = 0 WHERE id = 'redis:redis'").run();
});

describe("POST /v1/check, ecosystem product", () => {
  it("seeds the product docs the pipeline makes from the fixtures", async () => {
    const { results } = await env.DB.prepare("SELECT id, component FROM advisories WHERE ecosystem = 'product' ORDER BY component, id").all<{ id: string; component: string }>();
    expect(results.map((r) => r.component).sort()).toEqual(["f5:nginx", "f5:nginx", "openssl:openssl"]);
    expect(new Set([nginxId, opensslId, freeTextId]).size).toBe(3);
  });

  it("an affected version by alias returns the advisory with fixed_in, and reports the caller's dependency", async () => {
    const dep = { ecosystem: "product", name: "nginx", version: "1.25.3" };
    const a = await postCheck([dep]);
    expect(a.checked).toBe(1);
    const hit = a.affected.filter((x) => x.advisory_id === nginxId);
    expect(hit).toHaveLength(1);
    expect(hit[0].dependency).toEqual(dep);
    expect(hit[0].fixed_in).toBe("1.26.2");
    expect(hit[0].cve_ids).toEqual(["CVE-2024-7347"]);
    expect(hit[0].url).toBe("https://www.cve.org/CVERecord?id=CVE-2024-7347");
  });

  it("a version on the later fix line (nginx 1.27.0) is affected with that line's fix, and its fix (1.27.1) is not", async () => {
    const dep = { ecosystem: "product", name: "nginx", version: "1.27.0" };
    const a = await postCheck([dep]);
    const hit = a.affected.filter((x) => x.advisory_id === nginxId);
    expect(hit).toHaveLength(1);
    expect(hit[0].dependency).toEqual(dep);
    expect(hit[0].fixed_in).toBe("1.27.1");
    const fixedDep = { ecosystem: "product", name: "nginx", version: "1.27.1" };
    const b = await postCheck([fixedDep]);
    expect(b.affected.filter((x) => x.advisory_id === nginxId)).toEqual([]);
  });

  it("the alias lookup is case- and space-insensitive, and the catalog id resolves too", async () => {
    const a = await postCheck([
      { ecosystem: "product", name: " NGINX ", version: "1.25.3" },
      { ecosystem: "product", name: "openssl:openssl", version: "3.3.1" },
    ]);
    expect(a.affected.map((x) => x.advisory_id).sort()).toEqual([nginxId, opensslId].sort());
    expect(a.affected.find((x) => x.advisory_id === opensslId)!.fixed_in).toBe("3.3.2");
  });

  it("at the fixed version the advisory is not in affected, and the product is not reported clean", async () => {
    const dep = { ecosystem: "product", name: "openssl", version: "3.3.2" };
    const a = await postCheck([dep]);
    expect(a.affected).toEqual([]);
    expect(a.skipped).toContainEqual({ dependency: dep, reason: "partial_coverage", since: CURSOR_START });
  });

  it("a name with no alias is skipped as unknown_product, never as clean", async () => {
    const dep = { ecosystem: "product", name: "nginx-ui", version: "1.0.0" };
    const a = await postCheck([dep]);
    expect(a.affected).toEqual([]);
    expect(a.skipped).toEqual([{ dependency: dep, reason: "unknown_product" }]);
  });

  it("a disabled catalog product is skipped as unknown_product (by alias and by id)", async () => {
    const byAlias = { ecosystem: "product", name: "redis", version: "7.2.0" };
    const byId = { ecosystem: "product", name: "redis:redis", version: "7.2.0" };
    const a = await postCheck([byAlias, byId]);
    expect(a.skipped).toEqual(expect.arrayContaining([
      { dependency: byAlias, reason: "unknown_product" },
      { dependency: byId, reason: "unknown_product" },
    ]));
    expect(a.skipped).toHaveLength(2);
  });

  it("the free-text advisory gives invalid_range with its id", async () => {
    const dep = { ecosystem: "product", name: "nginx", version: "1.26.2" };
    const a = await postCheck([dep]);
    expect(a.affected).toEqual([]);
    expect(a.skipped).toContainEqual({ dependency: dep, reason: "invalid_range", advisory_ids: [freeTextId] });
  });

  it("coverage reports product since the cvelist cursor start, complete false", async () => {
    const a = await postCheck([{ ecosystem: "product", name: "nginx", version: "1.25.3" }]);
    expect(a.coverage).toContainEqual({ ecosystem: "product", since: CURSOR_START, complete: false });
  });

  it("an npm dependency in the same body is still matched", async () => {
    const npm = { ecosystem: "npm", name: "tcs124-npm-fixture", version: "22.1.0" };
    const a = await postCheck([npm, { ecosystem: "product", name: "nginx", version: "1.25.3" }]);
    expect(a.checked).toBe(2);
    expect(a.affected.some((x) => x.advisory_id === idFor("PR124", 1) && x.dependency.name === npm.name)).toBe(true);
    expect(a.affected.some((x) => x.advisory_id === nginxId)).toBe(true);
  });
});
