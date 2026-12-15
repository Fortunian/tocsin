import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { markProductHistoryComplete } from "../../src/check/product";
import { call, seedAdvisory, seedKey, seedList, uid } from "../watch/helpers.tcs-37";

// TCS-138: coverage for the `product` namespace is per product. A product reads
// complete: false until its own history is imported (product_catalog.history_complete).
// Every case goes through the production entry (exports.default.fetch).

interface CoverageEntry {
  ecosystem: string;
  product?: string;
  since: string | null;
  complete: boolean;
}
interface CheckAnswer {
  checked: number;
  affected: { advisory_id: string; dependency: { name: string } }[];
  skipped: { reason: string; since?: string | null; dependency?: { name: string } }[];
  coverage: CoverageEntry[];
}

const NGINX = "f5:nginx";
const POSTGRES = "postgresql:postgresql";
// Catalog products this file marks; afterEach puts them back to "no history".
const touched = new Set<string>();

async function check(ip: string, dependencies: unknown[]): Promise<CheckAnswer> {
  const res = await exports.default.fetch("https://tocsin.test/v1/check", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ dependencies }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as CheckAnswer;
}

async function mark(product: string, since: string): Promise<void> {
  touched.add(product);
  await markProductHistoryComplete(env.DB, product, since);
}

async function cvelistSince(): Promise<string> {
  const row = await env.DB.prepare("SELECT coverage_since FROM sources WHERE id = 'cvelist'").first<{ coverage_since: string | null }>();
  if (!row?.coverage_since) throw new Error("fixture: cvelist has no coverage_since");
  return row.coverage_since;
}

// A catalog product of its own, so a seeded advisory never meets another case.
async function seedProduct(): Promise<{ id: string; alias: string }> {
  const tag = uid("p138").slice(2, 12).toLowerCase();
  const id = `vend${tag}:prod${tag}`;
  const alias = `prod${tag}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', 1, '2026-12-15T00:00:00Z')").bind(id, alias),
    env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?), (?, ?)").bind(alias, id, id, id),
  ]);
  return { id, alias };
}

const productEntry = (r: { coverage: CoverageEntry[] }, product: string) => r.coverage.find((c) => c.ecosystem === "product" && c.product === product);
const partialFor = (r: { skipped: CheckAnswer["skipped"] }, name: string) => r.skipped.filter((s) => s.reason === "partial_coverage" && s.dependency?.name === name);

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  for (const id of touched) {
    await env.DB.prepare("UPDATE product_catalog SET history_complete = 0, coverage_since = NULL WHERE id = ?").bind(id).run();
  }
  touched.clear();
  await env.DB.prepare("DELETE FROM backfill WHERE ecosystem = 'product'").run();
});

describe("POST /v1/check: product coverage is per product (TCS-138)", () => {
  it("1. nginx 1.20.0 with no history and no advisory is partial_coverage, never clean", async () => {
    const since = await cvelistSince();
    const r = await check("192.0.2.138", [{ ecosystem: "product", name: "nginx", version: "1.20.0" }]);
    expect(r.affected).toEqual([]);
    const gap = partialFor(r, NGINX);
    expect(gap).toHaveLength(1);
    expect(gap[0].since).toBe(since);
    const entry = productEntry(r, NGINX);
    expect(entry?.complete).toBe(false);
    expect(entry?.since).toBe(since);
  });

  it("2. the same product after its history import is complete, with its own since", async () => {
    await mark(NGINX, "1999-01-01T00:00:00Z");
    const r = await check("192.0.2.139", [{ ecosystem: "product", name: "nginx", version: "1.20.0" }]);
    const entry = productEntry(r, NGINX);
    expect(entry?.complete).toBe(true);
    expect(entry?.since).toBe("1999-01-01T00:00:00Z");
    expect(r.skipped.filter((s) => s.reason === "partial_coverage")).toEqual([]);
  });

  it("3. two products, only one imported: only the other one is partial", async () => {
    await mark(NGINX, "1999-01-01T00:00:00Z");
    const r = await check("192.0.2.140", [
      { ecosystem: "product", name: "nginx", version: "1.20.0" },
      { ecosystem: "product", name: "postgres", version: "16.2" },
    ]);
    expect(productEntry(r, NGINX)?.complete).toBe(true);
    expect(partialFor(r, NGINX)).toEqual([]);
    expect(productEntry(r, POSTGRES)?.complete).toBe(false);
    expect(partialFor(r, POSTGRES)).toHaveLength(1);
    expect(r.coverage.filter((c) => c.ecosystem === "product").map((c) => c.product)).toEqual([NGINX, POSTGRES]);
  });

  it("4. the stack upload route answers the same partial_coverage skip and complete: false entry", async () => {
    const p = await seedProduct();
    const key = await seedKey();
    const list = await seedList(key.id);
    const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: { items: [{ product: p.alias, version: "1.0.0" }] } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CheckAnswer;
    expect(partialFor(body, p.id)).toHaveLength(1);
    expect(productEntry(body, p.id)?.complete).toBe(false);
  });

  it("5. a namespace-wide backfill row `product` with done_at does not make a product complete", async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO backfill (ecosystem, started_at, done_at, coverage_since) VALUES ('product', '2026-12-15T00:00:00Z', '2026-12-15T01:00:00Z', '1999-01-01T00:00:00Z')",
    ).run();
    const r = await check("192.0.2.141", [{ ecosystem: "product", name: "nginx", version: "1.20.0" }]);
    expect(productEntry(r, NGINX)?.complete).toBe(false);
    expect(partialFor(r, NGINX)).toHaveLength(1);
  });

  it("6. a product with a finding and no history stays affected, and its coverage is still complete: false", async () => {
    const p = await seedProduct();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.0.0", fixed: "1.25.4" }] });
    const r = await check("192.0.2.142", [{ ecosystem: "product", name: p.alias, version: "1.20.0" }]);
    expect(r.affected.map((a) => a.advisory_id)).toEqual([adv.id]);
    expect(partialFor(r, p.id)).toEqual([]);
    expect(productEntry(r, p.id)?.complete).toBe(false);
  });
});
