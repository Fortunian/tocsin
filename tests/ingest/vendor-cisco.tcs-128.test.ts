import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { vendorCisco } from "../../src/ingest/vendor-cisco";
import { defaultRegistry } from "../../src/ingest/registry";
import fixture from "../fixtures/vendor-cisco/cisco-sa-iosxe-webui-privesc-j22saa4z.json";
import { advisoriesFor, countWrites, expectNoNetwork, feedFor, ledgerRow, run } from "./csaf-harness.tcs-128";

// TCS-128: vendor-cisco through the production ingester and registry, local fake feed.
let refused = 0;
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    refused += 1;
    throw new Error(`real network call refused: ${String(input)}`);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  expect(refused).toBe(0);
  vi.restoreAllMocks();
});

describe("vendor-cisco", () => {
  it("is in defaultRegistry and seeded enabled by migration 0042", async () => {
    expect(defaultRegistry["vendor-cisco"]).toBe(vendorCisco);
    const row = await env.DB.prepare("SELECT enabled, config_json FROM sources WHERE id = ?").bind("vendor-cisco").first<{ enabled: number; config_json: string }>();
    expect(row?.enabled).toBe(1);
    expect(JSON.parse(row!.config_json).max_writes_per_tick).toBe(200);
  });

  it("parses the fixture to the vendor's affected and fixed versions; skips the out-of-catalog product", async () => {
    const { feed, cve, path } = feedFor(fixture);
    const r = await run(vendorCisco, feed);
    expectNoNetwork(feed);
    expect(r.errors).toEqual([]);
    expect(r.upserted).toBe(1);
    const docs = await advisoriesFor(cve);
    expect(docs.map((d) => d.component)).toEqual(["cisco:ios_xe"]);
    expect(docs[0].ecosystem).toBe("product");
    expect(docs[0].affected).toEqual([{ introduced: "17.9.1", last_affected: "17.9.1" }, { introduced: "17.9.2", last_affected: "17.9.2" }, { introduced: "17.9.3", last_affected: "17.9.3" }]);
    expect(docs[0].fixed_versions).toEqual(["17.9.4a"]);
    expect(docs[0].sources[0]).toMatchObject({ source: "vendor-cisco", source_id: `${cve}|cisco:ios_xe` });
    expect((await ledgerRow("vendor_cisco_docs", path))?.state).toBe("ok");
  });

  it("a second run on the same document makes 0 advisory writes", async () => {
    const { feed, path } = feedFor(fixture);
    await run(vendorCisco, feed);
    await env.DB.prepare("UPDATE vendor_cisco_docs SET state = 'pending', next_check_at = '2000-01-01T00:00:00Z' WHERE doc_id = ?").bind(path).run();
    let second: Awaited<ReturnType<typeof run>> | undefined;
    const writes = await countWrites(async () => {
      second = await run(vendorCisco, feed, new Date("2099-06-01T00:00:00Z"), { cursor: "2099-12-31T00:00:00Z" });
    });
    expect(second?.upserted).toBe(0);
    expect(second?.unchanged).toBe(1);
    expect(writes).toBe(0);
  });

  it("an unknown document format records a warning, writes nothing, and fails terminal", async () => {
    const { feed, cve, path } = feedFor(fixture);
    feed.docs.set(path, { not: "csaf" });
    const r = await run(vendorCisco, feed);
    expect(r.upserted).toBe(0);
    expect(r.warnings?.join(" ")).toMatch(/does not parse/);
    expect(await advisoriesFor(cve)).toEqual([]);
    const row = await ledgerRow("vendor_cisco_docs", path);
    expect(row).toMatchObject({ state: "failed", next_check_at: null });
  });

  it("a fetch error is failed with a retry time, then terminal at max_attempts", async () => {
    const { feed, path } = feedFor(fixture, { status: 503 });
    await run(vendorCisco, feed, new Date("2099-06-01T00:00:00Z"), { max_attempts: 2, retry_after_s: 60 });
    expect(await ledgerRow("vendor_cisco_docs", path)).toMatchObject({ state: "failed", attempts: 1, next_check_at: "2099-06-01T00:01:00.000Z" });
    await run(vendorCisco, feed, new Date("2099-06-01T00:02:00Z"), { max_attempts: 2, retry_after_s: 60, cursor: "2099-12-31T00:00:00Z" });
    expect(await ledgerRow("vendor_cisco_docs", path)).toMatchObject({ state: "failed", attempts: 2, next_check_at: null });
  });
});
