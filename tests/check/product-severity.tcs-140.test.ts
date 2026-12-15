import { beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { docsOf } from "../../src/ingest/cvelist";
import jenkinsRec from "../fixtures/cvelist/CVE-2024-23897.json";
import redisRec from "../fixtures/cvelist/CVE-2024-31449.json";
import { FakeQueue, alignMatchCursor, call, cron, deliveriesOf, seedAdvisory, seedKey, seedList, uid, upload } from "../watch/helpers.tcs-37";

// TCS-140 item 4: product advisory severity falls back to the ADP CVSS
// metrics (CISA-ADP, NVD) when the CNA gives none, and a stack list lets an
// `unknown` product advisory pass its min_severity filter, marked unscored.

const RESOLVED = new Map([
  ["jenkins project|jenkins", "jenkins:jenkins"],
  ["redis|redis", "redis:redis"],
]);

type Rec = { containers: { cna: Record<string, unknown>; adp?: Record<string, unknown>[] } };
const clone = (r: unknown): Rec => JSON.parse(JSON.stringify(r)) as Rec;

function severity(record: unknown) {
  const docs = docsOf(record, RESOLVED, []);
  expect(docs).toHaveLength(1);
  return docs[0].doc.severity;
}

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("docsOf: severity from ADP when the CNA has none", () => {
  it("CVE-2024-23897 (no CNA metrics) reads CISA-ADP 9.8 critical", () => {
    expect(severity(jenkinsRec)).toEqual({ score: 9.8, label: "critical" });
  });

  it("a record with only an ADP `other` metric stays unknown", () => {
    const r = clone(jenkinsRec);
    r.containers.adp = [{ providerMetadata: { shortName: "CISA-ADP" }, metrics: [{ other: { type: "ssvc", content: {} } }] }];
    expect(severity(r)).toEqual({ label: "unknown" });
  });

  it("a CNA score wins over an ADP score", () => {
    const r = clone(redisRec);
    r.containers.adp = [{ providerMetadata: { shortName: "CISA-ADP" }, metrics: [{ cvssV3_1: { baseScore: 9.9 } }] }];
    expect(severity(r)).toEqual({ score: 7, label: "high" });
  });

  it("reads the ADP containers in record order", () => {
    const r = clone(jenkinsRec);
    r.containers.adp = [
      { providerMetadata: { shortName: "CVE" } },
      { providerMetadata: { shortName: "NVD" }, metrics: [{ cvssV3_1: { baseScore: 5.3 } }] },
      { providerMetadata: { shortName: "CISA-ADP" }, metrics: [{ cvssV3_1: { baseScore: 9.8 } }] },
    ];
    expect(severity(r)).toEqual({ score: 5.3, label: "medium" });
  });
});

async function seedProduct(): Promise<{ id: string; alias: string }> {
  const tag = uid("tcs140").slice(7, 19).toLowerCase();
  const id = `vtcs140s${tag}:ptcs140s${tag}`;
  const alias = `ptcs140s${tag}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', 1, '2026-12-15T00:00:00Z')").bind(id, alias),
    env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?), (?, ?)").bind(alias, id, id, id),
  ]);
  return { id, alias };
}

type Item = { unscored?: boolean; dependency: { name: string } };

describe("dependency match pass: a stack list with min_severity high", () => {
  async function stackList(alias: string): Promise<string> {
    const key = await seedKey();
    const list = await seedList(key.id, { filter: { min_severity: "high" } });
    const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: { items: [{ product: alias, version: "2.0.0" }] } });
    expect(res.status).toBe(200);
    return list;
  }

  it("delivers an unknown product advisory, marked unscored", async () => {
    const p = await seedProduct();
    const list = await stackList(p.alias);
    await alignMatchCursor();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "0", fixed: "3.0.0" }], label: "unknown" });
    await cron(new FakeQueue());
    const rows = await deliveriesOf(list);
    expect(rows.map((r) => [r.advisory_id, r.status])).toEqual([[adv.id, "pending"]]);
    const items = JSON.parse(rows[0].affected_json ?? "[]") as Item[];
    expect(items).toHaveLength(1);
    expect(items[0].unscored).toBe(true);
    expect(items[0].dependency.name).toBe(p.id);
  });

  it("a scored high product advisory is delivered with no unscored mark", async () => {
    const p = await seedProduct();
    const list = await stackList(p.alias);
    await alignMatchCursor();
    await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "0", fixed: "3.0.0" }], label: "high" });
    await cron(new FakeQueue());
    const rows = await deliveriesOf(list);
    expect(rows).toHaveLength(1);
    expect((JSON.parse(rows[0].affected_json ?? "[]") as Item[])[0].unscored).toBeUndefined();
  });

  it("a low product advisory is still dropped", async () => {
    const p = await seedProduct();
    const list = await stackList(p.alias);
    await alignMatchCursor();
    await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "0", fixed: "3.0.0" }], label: "low" });
    await cron(new FakeQueue());
    expect(await deliveriesOf(list)).toEqual([]);
  });

  it("an npm advisory with unknown severity is still dropped by min_severity high", async () => {
    const key = await seedKey();
    const list = await seedList(key.id, { filter: { min_severity: "high" } });
    const name = `tcs140-sev-${uid("n").slice(-10).toLowerCase()}`;
    expect((await upload(key.token, list, [{ ecosystem: "npm", name, version: "1.0.0" }])).status).toBe(200);
    await alignMatchCursor();
    await seedAdvisory({ ecosystem: "npm", component: name, label: "unknown" });
    await cron(new FakeQueue());
    expect(await deliveriesOf(list)).toEqual([]);
  });
});
