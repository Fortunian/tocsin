import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import nginxRec from "../fixtures/cvelist/CVE-2024-7347.json";
import { FakeQueue, alignMatchCursor, call, cron, deliveriesOf, seedKey, seedList } from "./helpers.tcs-37";

// TCS-129: the history backfill sends no alert. An existing stack list holds
// nginx 1.20.0; 1,000 old nginx records go through the import route; the
// dependency match pass (runCron) then makes 0 delivery rows: the 30-day age
// rule (webhooks.max_event_age_days) leaves them as history.
const TOKEN = "tok-fixture-import-129b";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function importBatch(records: unknown[], lastId: string): Promise<{ imported: number; errors: string[] }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://tocsin.test/v1/internal/import-product", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ records, last_id: lastId, skipped: 0 }),
    }),
    { ...env, IMPORT_TOKEN: TOKEN } as typeof env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  return (await res.json()) as { imported: number; errors: string[] };
}

describe("product history backfill and the 30-day age rule (TCS-129)", () => {
  it("1,000 old product advisories make 0 delivery rows for an existing stack list", async () => {
    const key = await seedKey();
    const list = await seedList(key.id);
    const up = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: { items: [{ product: "nginx", version: "1.20.0" }] } });
    expect(up.status).toBe(200);
    await alignMatchCursor();
    const orig = nginxRec.cveMetadata.cveId;
    let imported = 0;
    for (let b = 0; b < 10; b++) {
      const recs = Array.from({ length: 100 }, (_, i) => {
        const id = `CVE-2018-${String(1_290_000 + b * 100 + i)}`;
        const r = JSON.parse(JSON.stringify(nginxRec).split(orig).join(id)) as { cveMetadata: Record<string, string> };
        r.cveMetadata.datePublished = "2018-06-01T00:00:00Z";
        r.cveMetadata.dateUpdated = "2018-06-01T00:00:00Z";
        // Critical, so the stack list's min_severity "high" passes it: only the age rule can stop it.
        (r as unknown as { containers: { cna: { metrics: unknown[] } } }).containers.cna.metrics = [{ cvssV3_1: { baseScore: 9.8 } }];
        return r;
      });
      const a = await importBatch(recs, `CVE-2018-${1_290_000 + b * 100 + 99}`);
      expect(a.errors).toEqual([]);
      imported += a.imported;
    }
    expect(imported).toBe(1000);
    await cron(new FakeQueue());
    const rows = await deliveriesOf(list);
    expect(rows.filter((r) => r.status !== "skipped")).toEqual([]);
  }, 120_000);
});
