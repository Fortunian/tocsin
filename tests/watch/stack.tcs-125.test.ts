import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { FakeQueue, alignMatchCursor, call, cron, deliveriesOf, depCount, seedAdvisory, seedKey, seedList, seedPlan, uid } from "./helpers.tcs-37";

// TCS-125 acceptance: POST /v1/watchlists/:id/stack through the production
// entry (src/index.ts) and the dependency match pass through runCron. Each
// test seeds its own catalog product, key and list.

interface StackAnswer {
  watchlist_id: string;
  items: number;
  unresolved: Array<{ product: string; version: string }>;
  affected: Array<{ advisory_id: string; dependency: { ecosystem: string; name: string; version: string } }>;
}

// A catalog product with a unique id and alias (the dotted comparator).
async function seedProduct(enabled = 1): Promise<{ id: string; alias: string }> {
  const tag = uid("p").slice(2, 12).toLowerCase();
  const id = `vend${tag}:prod${tag}`;
  const alias = `prod${tag}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', ?, '2026-12-15T00:00:00Z')").bind(id, alias, enabled),
    env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?), (?, ?)").bind(alias, id, id, id),
  ]);
  return { id, alias };
}

const stack = (token: string, list: string, items: Array<{ product: string; version: string }>) => call("POST", `/v1/watchlists/${list}/stack`, { token, json: { items } });

async function minSeverity(list: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT json_extract(filter_json, '$.min_severity') AS m FROM watchlists WHERE id = ?").bind(list).first<{ m: string | null }>();
  return r?.m ?? null;
}

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("stack upload", () => {
  it("a JSON body stores the known items and answers unknown ones in unresolved", async () => {
    const p = await seedProduct();
    const off = await seedProduct(0);
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.0.0", fixed: "1.25.4" }] });
    const key = await seedKey();
    const list = await seedList(key.id);
    const res = await stack(key.token, list, [
      { product: p.alias, version: "1.25.3" },
      { product: "no-such-product-tcs125", version: "1.0" },
      { product: off.alias, version: "2.0" },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as StackAnswer;
    expect(body.items).toBe(1);
    expect(body.unresolved.map((u) => u.product).sort()).toEqual(["no-such-product-tcs125", off.alias].sort());
    expect(body.affected.map((a) => a.advisory_id)).toEqual([adv.id]);
    const rows = await env.DB.prepare("SELECT ecosystem, name, source FROM watchlist_dependencies WHERE watchlist_id = ?").bind(list).all();
    expect(rows.results).toEqual([{ ecosystem: "product", name: p.id, source: "stack" }]);
  });

  it("a tocsin.stack.yml upload stores the same items as JSON", async () => {
    const p = await seedProduct();
    const key = await seedKey();
    const list = await seedList(key.id);
    const yml = `# tocsin stack\nitems:\n  - product: ${p.alias}\n    version: "2.4.1"\n  - product: unknown-yml-tcs125\n    version: 1.0\n`;
    const form = new FormData();
    form.append("tocsin.stack.yml", new Blob([yml], { type: "application/yaml" }), "tocsin.stack.yml");
    const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, form });
    expect(res.status).toBe(200);
    const body = (await res.json()) as StackAnswer;
    expect(body.items).toBe(1);
    expect(body.unresolved).toEqual([{ product: "unknown-yml-tcs125", version: "1.0" }]);
    const row = await env.DB.prepare("SELECT dep_name, version FROM watchlist_dependencies WHERE watchlist_id = ?").bind(list).first();
    expect(row).toEqual({ dep_name: p.id, version: "2.4.1" });
  });

  it("a bad YAML shape is a 400 and writes nothing", async () => {
    const key = await seedKey();
    const list = await seedList(key.id);
    const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: undefined, form: (() => { const f = new FormData(); f.append("tocsin.stack.yml", "items: [a, b]\n"); return f; })() });
    expect(res.status).toBe(400);
    expect(await depCount(list)).toBe(0);
  });

  it("the upload replaces the set", async () => {
    const a = await seedProduct();
    const b = await seedProduct();
    const key = await seedKey();
    const list = await seedList(key.id);
    expect((await stack(key.token, list, [{ product: a.alias, version: "1.0" }])).status).toBe(200);
    expect((await stack(key.token, list, [{ product: b.alias, version: "1.0" }])).status).toBe(200);
    const rows = await env.DB.prepare("SELECT name FROM watchlist_dependencies WHERE watchlist_id = ?").bind(list).all();
    expect(rows.results).toEqual([{ name: b.id }]);
  });

  it("item 501 on the free plan is a 413 and the set is unchanged", async () => {
    const plan = await env.DB.prepare("SELECT max_stack_items FROM plans WHERE id = 'free'").first<{ max_stack_items: number }>();
    expect(plan?.max_stack_items).toBe(500);
    const p = await seedProduct();
    const key = await seedKey("free");
    const list = await seedList(key.id);
    expect((await stack(key.token, list, [{ product: p.alias, version: "1.0" }])).status).toBe(200);
    const items = Array.from({ length: 501 }, (_, i) => ({ product: p.alias, version: `1.${i}` }));
    const res = await stack(key.token, list, items);
    expect(res.status).toBe(413);
    expect(await depCount(list)).toBe(1);
    const ok = await stack(key.token, list, items.slice(0, 500));
    expect(ok.status).toBe(200);
    expect(await depCount(list)).toBe(500);
  });

  it("a plan with max_stack_items NULL fails closed", async () => {
    const plan = await seedPlan(2000);
    const p = await seedProduct();
    const key = await seedKey(plan);
    const list = await seedList(key.id);
    expect((await stack(key.token, list, [{ product: p.alias, version: "1.0" }])).status).toBe(500);
    expect(await depCount(list)).toBe(0);
  });

  it("min_severity: the first stack upload sets high, a later upload keeps the list's own value", async () => {
    const p = await seedProduct();
    const key = await seedKey();
    const fresh = await seedList(key.id);
    expect((await stack(key.token, fresh, [{ product: p.alias, version: "1.0" }])).status).toBe(200);
    expect(await minSeverity(fresh)).toBe("high");
    const set = await seedList(key.id, { filter: { min_severity: "low" } });
    expect((await stack(key.token, set, [{ product: p.alias, version: "1.0" }])).status).toBe(200);
    expect(await minSeverity(set)).toBe("low");
  });

  it("another key's list is a 404", async () => {
    const p = await seedProduct();
    const owner = await seedKey();
    const other = await seedKey();
    const list = await seedList(owner.id);
    expect((await stack(other.token, list, [{ product: p.alias, version: "1.0" }])).status).toBe(404);
  });
});

describe("delivery", () => {
  it("delivery: a new advisory for a stored product makes one delivery row, a second pass none", async () => {
    const p = await seedProduct();
    const key = await seedKey();
    const list = await seedList(key.id);
    expect((await stack(key.token, list, [{ product: p.alias, version: "1.25.3" }])).status).toBe(200);
    await alignMatchCursor();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.0.0", fixed: "1.25.4" }], label: "critical" });
    const queue = new FakeQueue();
    await cron(queue);
    const rows = await deliveriesOf(list);
    expect(rows.map((r) => [r.advisory_id, r.status])).toEqual([[adv.id, "pending"]]);
    expect(JSON.parse(rows[0].affected_json ?? "[]")[0].dependency).toMatchObject({ ecosystem: "product", version: "1.25.3" });
    await cron(new FakeQueue());
    expect(await deliveriesOf(list)).toHaveLength(1);
  });

  it("delivery: an advisory published 30+ days before the upload is skipped, not sent", async () => {
    const p = await seedProduct();
    const key = await seedKey();
    const list = await seedList(key.id);
    expect((await stack(key.token, list, [{ product: p.alias, version: "1.25.3" }])).status).toBe(200);
    await alignMatchCursor();
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.0.0", fixed: "1.25.4" }], label: "critical", publishedAt: old });
    await cron(new FakeQueue());
    expect((await deliveriesOf(list)).map((r) => r.status)).toEqual(["skipped"]);
  });
});
