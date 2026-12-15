// Vendor-product dependencies (TCS-124). A dependency of ecosystem "product"
// names a product by any alias in product_aliases. One indexed read resolves
// every name of a check: the alias primary key, then the catalog primary key.
import type { Dependency } from "./match";

export const PRODUCT_ECOSYSTEM = "product";

// Aliases are stored trimmed and lowercased (migrations/0039_product_catalog.sql).
export const productAlias = (name: string) => name.trim().toLowerCase();

// The same read also carries the history state of each product (TCS-138), so
// per-product coverage costs no extra statement.
export const PRODUCT_ALIAS_SQL =
  "SELECT a.alias AS alias, c.id AS id, c.comparator AS comparator, c.history_complete AS history_complete, c.coverage_since AS coverage_since FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id WHERE a.alias IN (SELECT value FROM json_each(?)) AND c.enabled = 1";

// The history state of one catalog product (TCS-138). `complete` is true only
// when history_complete is 1: absent or 0 is incomplete.
export interface ProductHistory {
  product: string;
  complete: boolean;
  since: string | null;
}

/**
 * Resolve product dependencies to their catalog id (the candidate component
 * "vendor:product") and comparator. Other dependencies pass unchanged. An
 * unknown name is returned in `unknown`. `history` has one entry per resolved
 * catalog id, deduped, in first-seen order.
 */
export async function resolveProducts(
  db: D1Database,
  deps: Dependency[],
): Promise<{ deps: Dependency[]; unknown: Dependency[]; history: ProductHistory[] }> {
  const aliases = [...new Set(deps.filter((d) => d.ecosystem === PRODUCT_ECOSYSTEM).map((d) => productAlias(d.name)))];
  if (aliases.length === 0) return { deps, unknown: [], history: [] };
  const { results } = await db
    .prepare(PRODUCT_ALIAS_SQL)
    .bind(JSON.stringify(aliases))
    .all<{ alias: string; id: string; comparator: string; history_complete: number | null; coverage_since: string | null }>();
  const byAlias = new Map(results.map((r) => [r.alias, r]));
  const out: Dependency[] = [];
  const unknown: Dependency[] = [];
  const history = new Map<string, ProductHistory>();
  for (const d of deps) {
    if (d.ecosystem !== PRODUCT_ECOSYSTEM) {
      out.push(d);
      continue;
    }
    const row = byAlias.get(productAlias(d.name));
    if (!row) {
      unknown.push(d);
      continue;
    }
    out.push({ ...d, name: row.id, comparator: row.comparator });
    if (!history.has(row.id)) history.set(row.id, { product: row.id, complete: row.history_complete === 1, since: row.coverage_since ?? null });
  }
  return { deps: out, unknown, history: [...history.values()] };
}

// The one writer of product_catalog.history_complete (TCS-138). The product
// history import calls it after the last batch of a product; `since` is the
// oldest date that import covers. Primary key update.
export const PRODUCT_HISTORY_DONE_SQL = "UPDATE product_catalog SET history_complete = 1, coverage_since = ? WHERE id = ?";

export async function markProductHistoryComplete(db: D1Database, productId: string, since: string): Promise<void> {
  await db.prepare(PRODUCT_HISTORY_DONE_SQL).bind(since, productId).run();
}
