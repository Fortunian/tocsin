import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { docsOf } from "../../src/ingest/cvelist";
import tomcatRec from "../fixtures/cvelist/CVE-2025-24813.json";
import { FakeQueue, alignMatchCursor, call, cron, deliveriesOf, seedAdvisory, seedKey, seedList, uid } from "../watch/helpers.tcs-37";

// TCS-144 items 3 and 5: the dependency match pass delivers a product advisory
// it cannot judge as "may affect you", and it reads a stored raw distro
// version with the same strip as /v1/check.

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function seedProduct(): Promise<{ id: string; alias: string }> {
  const tag = uid("tcs144").slice(7, 19).toLowerCase();
  const id = `vtcs144${tag}:ptcs144${tag}`;
  const alias = `ptcs144${tag}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', 1, '2026-12-15T00:00:00Z')").bind(id, alias),
    env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?), (?, ?)").bind(alias, id, id, id),
  ]);
  return { id, alias };
}

async function stackList(alias: string, version: string): Promise<string> {
  const key = await seedKey();
  const list = await seedList(key.id);
  const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: { items: [{ product: alias, version }] } });
  expect(res.status).toBe(200);
  return list;
}

type Item = { may_affect?: boolean; dependency: { name: string; version: string } };
const itemsOf = (json: string | null) => JSON.parse(json ?? "[]") as Item[];

describe("Tomcat 9.0.90 against CVE-2025-24813", () => {
  it("the real record's ranges hold 9.0.90; the pass writes 1 delivery, and a second pass no second one", async () => {
    const p = await seedProduct();
    const docs = docsOf(tomcatRec, new Map([["apache software foundation|apache tomcat", { id: p.id, comparator: "dotted" }]]), []);
    expect(docs).toHaveLength(1);
    const list = await stackList(p.alias, "9.0.90");
    await alignMatchCursor();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: docs[0].doc.affected });
    await cron(new FakeQueue());
    const rows = await deliveriesOf(list);
    expect(rows.map((r) => r.advisory_id)).toEqual([adv.id]);
    expect(itemsOf(rows[0].affected_json)[0].dependency.version).toBe("9.0.90");
    await cron(new FakeQueue());
    expect(await deliveriesOf(list)).toHaveLength(1);
  });

  it("a bound the comparator cannot read is delivered once with may_affect", async () => {
    const p = await seedProduct();
    const list = await stackList(p.alias, "9.0.90");
    await alignMatchCursor();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "9.0.0.X1", last_affected: "9.0.98" }] });
    await cron(new FakeQueue());
    const rows = await deliveriesOf(list);
    expect(rows.map((r) => r.advisory_id)).toEqual([adv.id]);
    expect(itemsOf(rows[0].affected_json)[0].may_affect).toBe(true);
    await cron(new FakeQueue());
    expect(await deliveriesOf(list)).toHaveLength(1);
  });
});

describe("a stored raw distro version", () => {
  it("1.24.0-1ubuntu1 stored before TCS-140 is matched as 1.24.0", async () => {
    const p = await seedProduct();
    const list = await stackList(p.alias, "1.24.0");
    // The row as an upload before TCS-140 stored it: the raw version.
    await env.DB.prepare("UPDATE watchlist_dependencies SET version = '1.24.0-1ubuntu1' WHERE watchlist_id = ?").bind(list).run();
    await alignMatchCursor();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.0.0", fixed: "1.25.0" }] });
    await cron(new FakeQueue());
    const rows = await deliveriesOf(list);
    expect(rows.map((r) => r.advisory_id)).toEqual([adv.id]);
    const item = itemsOf(rows[0].affected_json)[0];
    expect(item.dependency.version).toBe("1.24.0");
    expect(item.may_affect).toBeUndefined();
  });
});
