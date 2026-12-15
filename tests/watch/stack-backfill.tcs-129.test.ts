import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import base from "../fixtures/cvelist/derived-CVE-2024-7347-plus-openssl.json";
import { FakeQueue, alignMatchCursor, call, cron, deliveriesOf, seedKey, seedList } from "./helpers.tcs-37";

// TCS-129 acceptance: a history backfill through POST /v1/internal/import-product
// (production worker) never sends a webhook for a stored stack. The records are
// old (datePublished 2024), so the dependency pass marks them past the 30-day
// age rule (webhooks.max_event_age_days): no pending row, no queue message.
const TOKEN = "tok-backfill-129";
const TOTAL = 1000;
const BATCH = 100;

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

function record(n: number): unknown {
  const id = `CVE-2019-${String(950000 + n)}`;
  const r = JSON.parse(JSON.stringify(base).split("CVE-2024-7347").join(id)) as { containers: { cna: { metrics: unknown } } };
  // Critical, so the stack's high min_severity default lets it through: only
  // the age rule can keep it from a webhook.
  r.containers.cna.metrics = [{ format: "CVSS", cvssV3_1: { version: "3.1", baseScore: 9.8, baseSeverity: "CRITICAL", vectorString: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" } }];
  return r;
}

async function importBatch(records: unknown[], lastId: string, start: boolean): Promise<Response> {
  const worker = (await import("../../src/index")).default;
  const { createExecutionContext, waitOnExecutionContext } = await import("cloudflare:test");
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://tocsin.test/v1/internal/import-product", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ records, skipped: 0, last_id: lastId, start }),
    }),
    { ...env, IMPORT_TOKEN: TOKEN } as typeof env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("product history backfill", () => {
  it("1,000 old imported advisories for a stored nginx 1.20.0 stack make 0 sent or pending deliveries", async () => {
    const key = await seedKey();
    const list = await seedList(key.id, { delivery: "webhook" });
    const up = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, json: { items: [{ product: "nginx", version: "1.20.0" }] } });
    expect(up.status).toBe(200);
    await alignMatchCursor();

    let imported = 0;
    for (let i = 0; i < TOTAL; i += BATCH) {
      const recs = Array.from({ length: BATCH }, (_, j) => record(i + j));
      const last = (recs[recs.length - 1] as { cveMetadata: { cveId: string } }).cveMetadata.cveId;
      const res = await importBatch(recs, last, i === 0);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { imported: number; errors: string[] };
      expect(body.errors).toEqual([]);
      imported += body.imported;
    }
    expect(imported).toBe(TOTAL);

    const queue = new FakeQueue();
    for (let pass = 0; pass < 10; pass++) await cron(queue);
    const rows = await deliveriesOf(list);
    // Every match is recorded as skipped (aged), none is pending or sent.
    expect(rows).toHaveLength(TOTAL);
    expect(rows.filter((r) => r.status !== "skipped")).toEqual([]);
    expect(queue.forList(list)).toEqual([]);
    const stored = await env.DB.prepare("SELECT COUNT(*) AS n FROM advisory_cves WHERE cve LIKE 'CVE-2019-95%'").first<{ n: number }>();
    expect(stored?.n).toBeGreaterThanOrEqual(TOTAL);
  }, 120_000);
});
