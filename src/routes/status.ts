import { Hono } from "hono";
import type { Env } from "../env";
import { jsonUtf8 } from "../lib/http";
import { loadStatus } from "../site/data";
import { loadMailStatus } from "../mail/status";
import { loadSocialStatus } from "../social/status";

// Product coverage (TCS-129): one row per enabled catalog product, with 1 when
// at least one product advisory names it. product_catalog is under 200 rows
// (migration 0039); each EXISTS is one seek on idx_advisories_component_ecosystem.
export const PRODUCT_COVERAGE_SQL =
  "SELECT c.id, EXISTS (SELECT 1 FROM advisories a WHERE a.component = c.id AND a.ecosystem = 'product') AS covered FROM product_catalog c WHERE c.enabled = 1 ORDER BY c.id";

export async function loadProductCoverage(db: D1Database): Promise<{ enabled: number; covered: number; uncovered: string[] }> {
  const { results } = await db.prepare(PRODUCT_COVERAGE_SQL).all<{ id: string; covered: number }>();
  const uncovered = results.filter((r) => r.covered !== 1).map((r) => r.id);
  return { enabled: results.length, covered: results.length - uncovered.length, uncovered };
}

const status = new Hono<{ Bindings: Env }>();

// The social block (TCS-106), the product block (TCS-129) and the mail block
// (TCS-139) are read in parallel with the sources and coverage.
status.get("/", async (c) => {
  const [data, social, products, mail] = await Promise.all([
    loadStatus(c.env.DB, { ledger: true, coverage: true }),
    loadSocialStatus(c.env.DB, new Date()),
    loadProductCoverage(c.env.DB),
    loadMailStatus(c.env.DB),
  ]);
  return jsonUtf8(c, { ...data, social, products, mail }, 200, { "Cache-Control": "no-cache" });
});

export default status;
