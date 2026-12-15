import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { matchAdvisory } from "../../src/check/match/index";
import { docsOf, rangesOf } from "../../src/ingest/cvelist";
import worker from "../../src/index";
import type { Advisory } from "../../src/schema/advisory";
import jenkinsRec from "../fixtures/cvelist/CVE-2024-23897.json";
import mobyRec from "../fixtures/cvelist/CVE-2024-24557.json";
import redisRec from "../fixtures/cvelist/CVE-2024-31449.json";
import { FakeQueue, alignMatchCursor, call, cron, deliveriesOf, seedAdvisory, seedKey, seedList, uid } from "../watch/helpers.tcs-37";

// TCS-140 item 1: a product advisory is never clean when its ranges are
// missing, and the cvelist normalizer reads `defaultStatus: affected` and the
// ">= A, < B" text form of the real records CVE-2024-23897, CVE-2024-31449
// and CVE-2024-24557 (tests/fixtures/cvelist/README.md).

const RESOLVED = new Map([
  ["jenkins project|jenkins", "jenkins:jenkins"],
  ["redis|redis", "redis:redis"],
  ["moby|moby", "mobyproject:moby"],
]);

function docOf(record: unknown, warnings: string[] = []): Advisory {
  const docs = docsOf(record, RESOLVED, warnings);
  expect(docs).toHaveLength(1);
  return { id: "tcs140_fixture", ...docs[0].doc } as Advisory;
}

const dep = (name: string, version: string) => ({ ecosystem: "product", name, version, comparator: "dotted" });

type Versions = Parameters<typeof rangesOf>[0];
const jenkinsVersions = (jenkinsRec as { containers: { cna: { affected: { versions: Versions }[] } } }).containers.cna.affected[0].versions;

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("rangesOf: defaultStatus affected (CVE-2024-23897)", () => {
  it("gives the gaps between the unaffected entries", () => {
    expect(rangesOf(jenkinsVersions, "affected")).toEqual([
      { introduced: "1.606", fixed: "2.426.3" },
      { introduced: "2.427", fixed: "2.440.1" },
      { introduced: "2.441", fixed: "2.442" },
    ]);
  });

  it("keeps today's rule when defaultStatus is absent or unaffected", () => {
    expect(rangesOf(jenkinsVersions)).toEqual([]);
    expect(rangesOf(jenkinsVersions, "unaffected")).toEqual([]);
  });

  it("an unaffected entry with lessThanOrEqual gives null", () => {
    expect(rangesOf([{ status: "unaffected", version: "0", lessThanOrEqual: "1.0" }], "affected")).toBeNull();
  });

  it("an unaffected bound that is not a version gives null", () => {
    expect(rangesOf([{ status: "unaffected", version: "0", lessThan: "see notes" }], "affected")).toBeNull();
  });

  it("an open end after the last unaffected entry stays open", () => {
    expect(rangesOf([{ status: "unaffected", version: "0", lessThan: "1.2" }], "affected")).toEqual([{ introduced: "1.2" }]);
  });
});

describe("rangesOf: the text range form", () => {
  const one = (version: string) => rangesOf([{ status: "affected", version }]);

  it("parses the forms of CVE-2024-31449 and CVE-2024-24557", () => {
    expect(one(">= 7.0.0, < 7.2.6")).toEqual([{ introduced: "7.0.0", fixed: "7.2.6" }]);
    expect(one(" < 24.0.9")).toEqual([{ introduced: "0", fixed: "24.0.9" }]);
    expect(one("<= 3.1")).toEqual([{ introduced: "0", last_affected: "3.1" }]);
    expect(one(">= 1.0, <= 1.4")).toEqual([{ introduced: "1.0", last_affected: "1.4" }]);
    expect(one("= 2.0")).toEqual([{ introduced: "2.0", last_affected: "2.0" }]);
  });

  it("near misses stay null (check the advisory)", () => {
    expect(one("> 2.6, < 3")).toBeNull();
    expect(one("before 2.0")).toBeNull();
    expect(one(">= 1, < 2, < 3")).toBeNull();
    expect(one("!= 2.0")).toBeNull();
    expect(one("< 1.0, < 2.0")).toBeNull();
    expect(one("= 1.0, < 2.0")).toBeNull();
  });
});

describe("docsOf on the 3 real records", () => {
  it("redis CVE-2024-31449 gives 3 ranges and no text warning", () => {
    const warnings: string[] = [];
    const a = docOf(redisRec, warnings);
    expect(a.affected).toEqual([
      { introduced: "2.6", fixed: "6.2.16" },
      { introduced: "7.0.0", fixed: "7.2.6" },
      { introduced: "7.3.0", fixed: "7.4.1" },
    ]);
    expect(warnings.filter((w) => w.includes("not a version range"))).toEqual([]);
  });

  it("moby CVE-2024-24557 gives 2 ranges and no text warning", () => {
    const warnings: string[] = [];
    const a = docOf(mobyRec, warnings);
    expect(a.affected).toEqual([
      { introduced: "25.0.0", fixed: "25.0.2" },
      { introduced: "0", fixed: "24.0.9" },
    ]);
    expect(warnings.filter((w) => w.includes("not a version range"))).toEqual([]);
  });

  it("jenkins CVE-2024-23897 gives 3 ranges and no text warning", () => {
    const warnings: string[] = [];
    const a = docOf(jenkinsRec, warnings);
    expect(a.affected).toHaveLength(3);
    expect(warnings.filter((w) => w.includes("not a version range"))).toEqual([]);
  });

  it("matches the real versions", () => {
    const j = docOf(jenkinsRec);
    expect(matchAdvisory(dep("jenkins:jenkins", "2.441"), j).affected).toBe(true);
    expect(matchAdvisory(dep("jenkins:jenkins", "2.442"), j)).toEqual({ affected: false });
    expect(matchAdvisory(dep("jenkins:jenkins", "2.426.3"), j)).toEqual({ affected: false });
    expect(matchAdvisory(dep("jenkins:jenkins", "2.426.2"), j).affected).toBe(true);
    const r = docOf(redisRec);
    expect(matchAdvisory(dep("redis:redis", "7.2.5"), r)).toEqual({ affected: true, fixed_in: "7.2.6" });
    expect(matchAdvisory(dep("redis:redis", "7.2.6"), r)).toEqual({ affected: false });
    const m = docOf(mobyRec);
    expect(matchAdvisory(dep("mobyproject:moby", "24.0.8"), m)).toEqual({ affected: true, fixed_in: "24.0.9" });
    expect(matchAdvisory(dep("mobyproject:moby", "24.0.9"), m)).toEqual({ affected: false });
    expect(matchAdvisory(dep("mobyproject:moby", "25.0.1"), m)).toEqual({ affected: true, fixed_in: "25.0.2" });
  });
});

describe("matchAdvisory: an empty range", () => {
  it("a product advisory with affected [] is check_advisory, never clean", () => {
    const a = { ecosystem: "product", component: "f5:nginx", affected: [], fixed_versions: [] } as unknown as Advisory;
    expect(matchAdvisory(dep("f5:nginx", "1.25.3"), a)).toEqual({ affected: false, skipped: "check_advisory" });
  });

  it("an npm advisory with affected [] keeps affected false and no skip", () => {
    const a = { ecosystem: "npm", component: "left-pad-tcs140", affected: [], fixed_versions: [] } as unknown as Advisory;
    expect(matchAdvisory({ ecosystem: "npm", name: "left-pad-tcs140", version: "1.0.0" }, a)).toEqual({ affected: false });
  });

  it("an invalid version still answers invalid_version first", () => {
    const a = { ecosystem: "product", component: "f5:nginx", affected: [], fixed_versions: [] } as unknown as Advisory;
    expect(matchAdvisory(dep("f5:nginx", "latest"), a)).toEqual({ affected: false, skipped: "invalid_version" });
  });
});

// A catalog product with a unique id and alias (the dotted comparator).
async function seedProduct(): Promise<{ id: string; alias: string }> {
  const tag = uid("tcs140").slice(7, 19).toLowerCase();
  const id = `vtcs140${tag}:ptcs140${tag}`;
  const alias = `ptcs140${tag}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', 1, '2026-12-15T00:00:00Z')").bind(id, alias),
    env.DB.prepare("INSERT INTO product_aliases (alias, product_id) VALUES (?, ?), (?, ?)").bind(alias, id, id, id),
  ]);
  return { id, alias };
}

describe("POST /v1/check with a range-less product advisory", () => {
  it("answers skipped check_advisory with the advisory id", async () => {
    const p = await seedProduct();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [] });
    const res = await exports.default.fetch("https://tocsin.test/v1/check", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.141" },
      body: JSON.stringify({ dependencies: [{ ecosystem: "product", name: p.alias, version: "2.0.0" }] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { affected: unknown[]; skipped: { reason: string; advisory_ids?: string[] }[] };
    expect(body.affected).toEqual([]);
    expect(body.skipped.filter((s) => s.reason === "check_advisory").map((s) => s.advisory_ids)).toEqual([[adv.id]]);
  });
});

describe("dependency match pass: a range-less product advisory may affect a stack list", () => {
  async function stackList(alias: string): Promise<string> {
    const key = await seedKey();
    const list = await seedList(key.id);
    const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: { items: [{ product: alias, version: "2.441" }] } });
    expect(res.status).toBe(200);
    return list;
  }

  it("writes one delivery row with may_affect true, and a second pass writes no second row", async () => {
    const p = await seedProduct();
    const list = await stackList(p.alias);
    await alignMatchCursor();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [] });
    const q = new FakeQueue();
    await cron(q);
    const rows = await deliveriesOf(list);
    expect(rows.map((r) => [r.advisory_id, r.status])).toEqual([[adv.id, "pending"]]);
    const items = JSON.parse(rows[0].affected_json ?? "[]") as { may_affect?: boolean; fixed_in: string | null; dependency: { name: string } }[];
    expect(items).toHaveLength(1);
    expect(items[0].may_affect).toBe(true);
    expect(items[0].fixed_in).toBeNull();
    expect(items[0].dependency.name).toBe(p.id);
    await cron(new FakeQueue());
    expect(await deliveriesOf(list)).toHaveLength(1);
  });

  it("an aged range-less advisory is written as skipped, not sent", async () => {
    const p = await seedProduct();
    const list = await stackList(p.alias);
    await alignMatchCursor();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [], publishedAt: "2020-01-01T00:00:00Z" });
    const q = new FakeQueue();
    await cron(q);
    expect((await deliveriesOf(list)).map((r) => [r.advisory_id, r.status])).toEqual([[adv.id, "skipped"]]);
    expect(q.forList(list)).toHaveLength(0);
  });
});

describe("re-derive through POST /v1/internal/import-product", () => {
  const TOKEN = "tok-fixture-import-140";
  let seq = 1400000;

  async function post(records: unknown[], lastId: string): Promise<{ imported: number; unchanged: number; errors: string[] }> {
    const e = { ...env, IMPORT_TOKEN: TOKEN } as typeof env;
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://tocsin.test/v1/internal/import-product", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ records, last_id: lastId, skipped: 0 }),
      }),
      e,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    return (await res.json()) as { imported: number; unchanged: number; errors: string[] };
  }

  it("rewrites a stored range-less Jenkins row, and a second post is unchanged", async () => {
    seq += 1;
    const id = `CVE-2019-${seq}`;
    const record = JSON.parse(JSON.stringify(jenkinsRec).split("CVE-2024-23897").join(id)) as { containers: { cna: { affected: { versions: unknown[] }[] } } };
    // The row as an earlier normalizer stored it: no readable range.
    const stale = structuredClone(record);
    stale.containers.cna.affected[0].versions = [{ status: "affected", version: "see the advisory" }];
    expect((await post([stale], id)).errors).toEqual([]);
    const sid = `${id}|jenkins:jenkins`;
    const read = async () => {
      const row = await env.DB.prepare("SELECT a.doc_json FROM advisory_sources s JOIN advisories a ON a.id = s.advisory_id WHERE s.source = 'cvelist' AND s.source_id = ?").bind(sid).first<{ doc_json: string }>();
      return (JSON.parse(row?.doc_json ?? "{}") as Advisory).affected;
    };
    expect(await read()).toEqual([]);

    const first = await post([record], id);
    expect(first.errors).toEqual([]);
    expect(first.imported).toBe(1);
    expect(await read()).toEqual([
      { introduced: "1.606", fixed: "2.426.3" },
      { introduced: "2.427", fixed: "2.440.1" },
      { introduced: "2.441", fixed: "2.442" },
    ]);
    const second = await post([record], id);
    expect(second.imported).toBe(0);
    expect(second.unchanged).toBe(1);
  });
});
