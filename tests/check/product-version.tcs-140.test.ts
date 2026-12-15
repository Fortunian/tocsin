import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { compareDotted, dottedComparator } from "../../src/check/match/dotted";
import { matchAdvisory } from "../../src/check/match/index";
import { DOCUMENTED_STRIPS, normalizeProductVersion } from "../../src/check/product";
import { call, seedAdvisory, seedKey, seedList, uid } from "../watch/helpers.tcs-37";

// TCS-140 item 2: a product version that the catalog comparator cannot read
// is `invalid_version` on every surface, whether or not a candidate advisory
// exists. Documented distro and edition suffixes are stripped, and the answer
// states the stripped form (`version_input` keeps the text that was sent).

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

type Dep = { name: string; version: string; version_input?: string };
type CheckBody = { checked: number; affected: { dependency: Dep; advisory_id: string }[]; skipped: { dependency: Dep; reason: string }[] };

let ipN = 150;
async function check(deps: { name: string; version: string }[], ip = `203.0.113.${ipN++}`): Promise<CheckBody> {
  const res = await exports.default.fetch("https://tocsin.test/v1/check", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ dependencies: deps.map((d) => ({ ecosystem: "product", ...d })) }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as CheckBody;
}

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

describe("dotted comparator: pre-release and post-release order", () => {
  it("puts a post-release letter after the bare release and keeps OpenSSH p1", () => {
    expect(compareDotted("1.1.1w", "1.1.1")).toBe(1);
    expect(dottedComparator.valid("9.6p1")).toBe(true);
    expect(compareDotted("9.6p1", "9.6p2")).toBe(-1);
  });

  it("puts a pre-release before the release, with or without a separator", () => {
    expect(compareDotted("1.25.0rc1", "1.25.0")).toBe(-1);
    expect(compareDotted("1.25.0-rc1", "1.25.0")).toBe(-1);
    expect(compareDotted("1.25.0rc1", "1.25.0rc2")).toBe(-1);
    expect(compareDotted("1.25.0beta1", "1.25.0rc1")).toBe(-1);
    expect(compareDotted("1.25.0alpha2", "1.25.0beta1")).toBe(-1);
    expect(compareDotted("1.25.0rc1", "1.24.9")).toBe(1);
    expect(compareDotted("1.25.0-rc1", "1.25.0rc1")).toBe(0);
  });

  it("refuses a distro revision as is", () => {
    expect(dottedComparator.valid("1.24.0-1ubuntu1")).toBe(false);
    expect(dottedComparator.valid("1.24.0-foo")).toBe(false);
  });
});

describe("normalizeProductVersion: documented strips only", () => {
  it.each([
    ["1.24.0-1ubuntu1", "1.24.0"],
    ["1.24.0-1~deb12u1", "1.24.0"],
    ["1.24.0-r0", "1.24.0"],
    ["16.1-1.pgdg120+1", "16.1"],
    ["8.0.36-1.el9", "8.0.36"],
    ["1.24.0~bpo12", "1.24.0"],
    ["2.4.57+deb12u2", "2.4.57"],
    ["1.15.0+ent", "1.15.0"],
    ["1.15.0-ent", "1.15.0"],
    ["16.5.1-ee", "16.5.1"],
    ["16.5.1-ce", "16.5.1"],
    ["10.11.6-MariaDB", "10.11.6"],
    ["10.11.6-mariadb", "10.11.6"],
  ])("%s gives %s", (input, out) => {
    expect(normalizeProductVersion(input, "dotted")).toEqual({ version: out, stripped: true });
  });

  it("keeps a version the comparator accepts as is", () => {
    expect(normalizeProductVersion("1.25.0rc1", "dotted")).toEqual({ version: "1.25.0rc1", stripped: false });
    expect(normalizeProductVersion("9.6p1", "dotted")).toEqual({ version: "9.6p1", stripped: false });
  });

  it.each(["1.24.0-foo", "latest", "not-a-version", "", "1.24.0-1", "1.24.0+build5"])("%j is invalid", (input) => {
    expect(normalizeProductVersion(input, "dotted")).toBeNull();
  });

  // A Debian tilde before a pre-release tag is part of the version
  // (2.4.0~rc2 sorts before 2.4.0). It keeps the tag, never becomes the release.
  it.each([
    ["2.4.0~rc2", "2.4.0rc2"],
    ["2.4.0~beta1", "2.4.0beta1"],
    ["2.4.0~rc2-1~deb12u1", "2.4.0rc2"],
    ["2.4.0~rc2-1ubuntu1", "2.4.0rc2"],
    ["2.4.0~alpha~bpo12", "2.4.0alpha"],
  ])("pre-release tilde %s gives %s", (input, out) => {
    expect(normalizeProductVersion(input, "dotted")).toEqual({ version: out, stripped: true });
  });

  it.each(["2.4.0~rc2-1", "2.4.0~bpo12~rc1"])("pre-release tilde %j that no strip reads is invalid", (input) => {
    expect(normalizeProductVersion(input, "dotted")).toBeNull();
  });

  it("never reports a tilde pre-release of the fixed version as clean", () => {
    const adv = {
      id: "tcs_TCS140TILDE0000000000",
      ecosystem: "product",
      component: "acme:widget",
      affected: [{ introduced: "0", fixed: "2.4.0" }],
      fixed_versions: ["2.4.0"],
    } as never;
    for (const input of ["2.4.0~rc2", "2.4.0~rc2-1~deb12u1"]) {
      const v = normalizeProductVersion(input, "dotted");
      expect(v, input).not.toBeNull();
      expect(matchAdvisory({ ecosystem: "product", name: "acme:widget", version: v!.version, comparator: "dotted" }, adv), input).toEqual({
        affected: true,
        fixed_in: "2.4.0",
      });
    }
    expect(normalizeProductVersion("2.4.0~rc2-1", "dotted")).toBeNull();
  });

  it("strips nothing for an appliance comparator", () => {
    expect(normalizeProductVersion("7.4.3-ee", "fortios")).toBeNull();
  });

  it("documents each strip", () => {
    for (const s of DOCUMENTED_STRIPS) expect(s.doc.length).toBeGreaterThan(10);
  });

  it("reads a long input in linear time", () => {
    const t = performance.now();
    expect(normalizeProductVersion("1" + "-1".repeat(40_000), "dotted")).toBeNull();
    expect(performance.now() - t).toBeLessThan(200);
  });
});

describe("POST /v1/check", () => {
  it("nginx not-a-version with no candidate advisory is skipped invalid_version, never clean", async () => {
    const body = await check([{ name: "nginx", version: "not-a-version" }]);
    expect(body.affected).toEqual([]);
    expect(body.skipped).toHaveLength(1);
    expect(body.skipped[0]).toMatchObject({ reason: "invalid_version", dependency: { name: "nginx", version: "not-a-version" } });
  });

  it("latest and 1.24.0-foo are invalid_version", async () => {
    const body = await check([{ name: "nginx", version: "latest" }, { name: "nginx", version: "1.24.0-foo" }]);
    expect(body.skipped.map((s) => [s.dependency.version, s.reason])).toEqual([
      ["latest", "invalid_version"],
      ["1.24.0-foo", "invalid_version"],
    ]);
  });

  it("a distro build is checked as its stripped version and states both forms", async () => {
    const p = await seedProduct();
    const adv = await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.20.0", fixed: "1.24.1" }] });
    const body = await check([{ name: p.alias, version: "1.24.0-1ubuntu1" }]);
    expect(body.skipped).toEqual([]);
    expect(body.affected.map((a) => a.advisory_id)).toEqual([adv.id]);
    expect(body.affected[0].dependency.version).toBe("1.24.0");
    expect(body.affected[0].dependency.version_input).toBe("1.24.0-1ubuntu1");
  });

  it("a version kept as is carries no version_input", async () => {
    const p = await seedProduct();
    await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.20.0", fixed: "1.24.1" }] });
    const body = await check([{ name: p.alias, version: "1.24.0" }]);
    expect(body.affected).toHaveLength(1);
    expect(body.affected[0].dependency.version_input).toBeUndefined();
  });

  it("a pre-release before the fix is affected", async () => {
    const p = await seedProduct();
    await seedAdvisory({ ecosystem: "product", component: p.id, affected: [{ introduced: "1.20.0", fixed: "1.25.0" }] });
    const body = await check([{ name: p.alias, version: "1.25.0rc1" }, { name: p.alias, version: "1.25.0" }]);
    expect(body.affected.map((a) => a.dependency.version)).toEqual(["1.25.0rc1"]);
  });
});

describe("POST /v1/watchlists/:id/stack", () => {
  it("answers an invalid version in unresolved and does not store it", async () => {
    const p = await seedProduct();
    const key = await seedKey();
    const list = await seedList(key.id);
    const res = await call("POST", `/v1/watchlists/${list}/stack`, {
      token: key.token,
      json: { items: [{ product: "nginx", version: "not-a-version" }, { product: p.alias, version: "1.24.0-1ubuntu1" }] },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: number; unresolved: unknown[] };
    expect(body.unresolved).toEqual([{ product: "nginx", version: "not-a-version", reason: "invalid_version" }]);
    expect(body.items).toBe(1);
    const { results } = await env.DB.prepare("SELECT dep_name, version FROM watchlist_dependencies WHERE watchlist_id = ? ORDER BY dep_name").bind(list).all();
    expect(results).toEqual([{ dep_name: p.id, version: "1.24.0" }]);
  });
});
