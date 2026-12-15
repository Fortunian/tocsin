import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import nginxRec from "../fixtures/cvelist/CVE-2021-23017.json";
import { FakeQueue, alignMatchCursor, call, cron, deliveriesOf, seedKey, seedList, uid } from "../watch/helpers.tcs-37";

// TCS-138 (C1): the final batch of a full CVE List import pass sets
// product_catalog.history_complete and coverage_since per product. Before this
// change the import route wrote only the namespace-wide backfill row, so no
// product could ever read complete: true. Every case drives the production
// worker (POST /v1/internal/import-product, POST /v1/check).
const TOKEN = "tok-fixture-import-138";
const BASE = "https://tocsin.test/v1/internal/import-product";
const NGINX = "f5:nginx";
const LAST = "CVE-9999-9999999";

interface Answer {
  imported: number;
  errors: string[];
  products_marked?: number;
}
interface CoverageEntry {
  ecosystem: string;
  product?: string;
  complete: boolean;
}
interface CheckAnswer {
  affected: { cve_ids?: string[] }[];
  skipped: { reason: string; dependency?: { name: string } }[];
  coverage: CoverageEntry[];
}

const ownProducts: string[] = [];

async function post(body: unknown): Promise<Answer> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(BASE, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    { ...env, IMPORT_TOKEN: TOKEN } as typeof env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  return (await res.json()) as Answer;
}

// The first batch of a full pass: the real nginx record (CVE-2021-23017), start: true.
const startBatch = () => post({ records: [nginxRec], last_id: "CVE-2021-23017", skipped: 0, start: true });
const finalBatch = () => post({ records: [], last_id: LAST, skipped: 0, final: true });

async function backfillRow(): Promise<{ started_at: string; coverage_since: string | null; done_at: string | null }> {
  const row = await env.DB.prepare("SELECT started_at, coverage_since, done_at FROM backfill WHERE ecosystem = 'product'").first<{
    started_at: string;
    coverage_since: string | null;
    done_at: string | null;
  }>();
  if (!row) throw new Error("no product backfill row");
  return row;
}

async function history(id: string): Promise<{ history_complete: number; coverage_since: string | null }> {
  const row = await env.DB.prepare("SELECT history_complete, coverage_since FROM product_catalog WHERE id = ?").bind(id).first<{
    history_complete: number;
    coverage_since: string | null;
  }>();
  if (!row) throw new Error(`no catalog row ${id}`);
  return row;
}

async function markedIds(): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT id FROM product_catalog WHERE history_complete = 1 ORDER BY id").all<{ id: string }>();
  return results.map((r) => r.id);
}

// The enabled products that were in the catalog when the pass started.
async function eligibleIds(startedAt: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT id FROM product_catalog WHERE enabled = 1 AND julianday(added_at) <= julianday(?) ORDER BY id")
    .bind(startedAt)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

async function addProduct(enabled: 0 | 1, addedAt: string): Promise<string> {
  const tag = uid("h138").slice(2, 12).toLowerCase();
  const id = `vend${tag}:prod${tag}`;
  await env.DB.prepare("INSERT INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES (?, ?, 'software', 'dotted', ?, ?)")
    .bind(id, `prod${tag}`, enabled, addedAt)
    .run();
  ownProducts.push(id);
  return id;
}

async function check(ip: string): Promise<CheckAnswer> {
  const res = await exports.default.fetch("https://tocsin.test/v1/check", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ dependencies: [{ ecosystem: "product", name: "nginx", version: "1.20.0" }] }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as CheckAnswer;
}
const nginxEntry = (r: CheckAnswer) => r.coverage.find((c) => c.ecosystem === "product" && c.product === NGINX);
const nginxPartial = (r: CheckAnswer) => r.skipped.filter((s) => s.reason === "partial_coverage" && s.dependency?.name === NGINX);

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  await env.DB.prepare("UPDATE product_catalog SET history_complete = 0, coverage_since = NULL").run();
  await env.DB.prepare("DELETE FROM backfill WHERE ecosystem = 'product'").run();
  for (const id of ownProducts.splice(0)) await env.DB.prepare("DELETE FROM product_catalog WHERE id = ?").bind(id).run();
});

describe("POST /v1/internal/import-product marks product history (TCS-138)", () => {
  it("1. start then final sets history_complete and coverage_since on every enabled product in the catalog at the start; products_marked = that count", async () => {
    const first = await startBatch();
    expect(first.errors).toEqual([]);
    const fin = await finalBatch();
    const row = await backfillRow();
    expect(row.done_at).not.toBeNull();
    expect(row.coverage_since).not.toBeNull();
    const eligible = await eligibleIds(row.started_at);
    expect(eligible.length).toBeGreaterThan(1);
    expect(eligible).toContain(NGINX);
    expect(await markedIds()).toEqual(eligible);
    expect(fin.products_marked).toBe(eligible.length);
    for (const id of eligible) expect((await history(id)).coverage_since).toBe(row.coverage_since);
  });

  it("2. a batch that is not final marks nothing", async () => {
    const first = await startBatch();
    expect(first.products_marked).toBe(0);
    const mid = await post({ records: [], last_id: "CVE-2022-0000001", skipped: 0 });
    expect(mid.products_marked).toBe(0);
    expect(await markedIds()).toEqual([]);
  });

  it("3. a disabled product and a product added after the start stay 0; the others are marked", async () => {
    const disabled = await addProduct(0, "2020-01-01T00:00:00Z");
    const late = await addProduct(1, "2099-01-01T00:00:00Z");
    await startBatch();
    const fin = await finalBatch();
    expect(await history(disabled)).toEqual({ history_complete: 0, coverage_since: null });
    expect(await history(late)).toEqual({ history_complete: 0, coverage_since: null });
    expect((await history(NGINX)).history_complete).toBe(1);
    const marked = await markedIds();
    expect(marked).not.toContain(disabled);
    expect(marked).not.toContain(late);
    expect(fin.products_marked).toBe(marked.length);
  });

  it("4. a replayed final batch changes 0 rows and keeps the first coverage_since", async () => {
    await startBatch();
    const fin = await finalBatch();
    expect(fin.products_marked).toBeGreaterThan(0);
    const before = await history(NGINX);
    expect(before.history_complete).toBe(1);
    const again = await finalBatch();
    expect(again.products_marked).toBe(0);
    expect(await history(NGINX)).toEqual(before);
  });

  it("5. POST /v1/check nginx 1.20.0 answers complete: false before the final batch and complete: true after it", async () => {
    await startBatch();
    const before = await check("192.0.2.181");
    expect(nginxEntry(before)?.complete).toBe(false);
    await finalBatch();
    const after = await check("192.0.2.182");
    expect(nginxEntry(after)).toMatchObject({ ecosystem: "product", product: NGINX, complete: true });
    expect(nginxPartial(after)).toEqual([]);
  });

  it("6. after the mark, an existing stack list holding nginx 1.20.0 gets 0 delivery rows (30-day age rule)", async () => {
    const key = await seedKey();
    const list = await seedList(key.id);
    const up = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: { items: [{ product: "nginx", version: "1.20.0" }] } });
    expect(up.status).toBe(200);
    await alignMatchCursor();
    await startBatch();
    await finalBatch();
    expect((await history(NGINX)).history_complete).toBe(1);
    await cron(new FakeQueue());
    const rows = await deliveriesOf(list);
    expect(rows.filter((r) => r.status !== "skipped")).toEqual([]);
  });
});
