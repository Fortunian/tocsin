// GET /v1/products?q= (TCS-125): the product catalog by alias prefix, so a
// user finds the name to put in tocsin.stack.yml. Public, no key. One read:
// a range on the product_aliases primary key, then the product_catalog
// primary key. Enabled products only, one row per product, at most
// settings.products.search_page_cap rows (1..100, CLAUDE.md rule 8). ETag
// over the answer, 304 on If-None-Match. Per-IP rate limit (TCS-140): the
// feed budget settings.feed.anon_rate_per_minute, shared with /v1/events.
import { Hono } from "hono";
import type { Env } from "../env";
import { ifNoneMatchHits } from "../feed/etag";
import { jsonUtf8 } from "../lib/http";
import { getSettingInt } from "../lib/settings";
import { productAlias } from "../check/product";
import { rateLimit } from "../middleware/ratelimit";

// Code fallback only. The live value is settings.products.search_page_cap
// (migrations/0041_stack_watch.sql).
export const FALLBACK_SEARCH_PAGE_CAP = 100;
export const SEARCH_PAGE_MAX = 100;
// Longest q accepted: no alias is longer in the catalog.
const MAX_Q = 100;

// ?1 the lowercased prefix, ?2 the cap. The upper bound is the prefix plus
// the highest code point, so the range stays on the alias primary key.
export const PRODUCT_SEARCH_SQL = `SELECT c.id AS id, c.display_name AS display_name, c.family AS family, MIN(a.alias) AS alias
  FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id
  WHERE a.alias >= ?1 AND a.alias < ?1 || char(1114111) AND c.enabled = 1
  GROUP BY c.id ORDER BY c.id LIMIT ?2`;

const products = new Hono<{ Bindings: Env }>();

products.use("*", rateLimit);

products.get("/", async (c) => {
  const q = productAlias(c.req.query("q") ?? "");
  if (q === "" || q.length > MAX_Q) return jsonUtf8(c, { error: `q must be 1..${MAX_Q} characters, for example q=nginx` }, 400);
  const capRaw = await getSettingInt(c.env.DB, "products.search_page_cap", FALLBACK_SEARCH_PAGE_CAP);
  const cap = capRaw >= 1 && capRaw <= SEARCH_PAGE_MAX ? capRaw : FALLBACK_SEARCH_PAGE_CAP;
  const { results } = await c.env.DB.prepare(PRODUCT_SEARCH_SQL).bind(q, cap).all<{ id: string; display_name: string; family: string; alias: string }>();
  const body = { q, products: results.map(({ id, display_name, family }) => ({ id, display_name, family })) };
  const text = JSON.stringify(body);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const etag = `"${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32)}"`;
  const headers = { ETag: etag, "Cache-Control": "public, max-age=300" };
  if (ifNoneMatchHits(c.req.header("If-None-Match"), etag)) return c.body(null, 304, headers);
  return jsonUtf8(c, body, 200, headers);
});

export default products;
