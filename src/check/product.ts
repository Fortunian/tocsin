// Vendor-product dependencies (TCS-124). A dependency of ecosystem "product"
// names a product by any alias in product_aliases. One indexed read resolves
// every name of a check: the alias primary key, then the catalog primary key.
import type { Dependency } from "./match";

export const PRODUCT_ECOSYSTEM = "product";

// Aliases are stored trimmed and lowercased (migrations/0039_product_catalog.sql).
export const productAlias = (name: string) => name.trim().toLowerCase();

export const PRODUCT_ALIAS_SQL =
  "SELECT a.alias AS alias, c.id AS id, c.comparator AS comparator FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id WHERE a.alias IN (SELECT value FROM json_each(?)) AND c.enabled = 1";

/**
 * Resolve product dependencies to their catalog id (the candidate component
 * "vendor:product") and comparator. Other dependencies pass unchanged. An
 * unknown name is returned in `unknown`.
 */
export async function resolveProducts(db: D1Database, deps: Dependency[]): Promise<{ deps: Dependency[]; unknown: Dependency[] }> {
  const aliases = [...new Set(deps.filter((d) => d.ecosystem === PRODUCT_ECOSYSTEM).map((d) => productAlias(d.name)))];
  if (aliases.length === 0) return { deps, unknown: [] };
  const { results } = await db.prepare(PRODUCT_ALIAS_SQL).bind(JSON.stringify(aliases)).all<{ alias: string; id: string; comparator: string }>();
  const byAlias = new Map(results.map((r) => [r.alias, r]));
  const out: Dependency[] = [];
  const unknown: Dependency[] = [];
  for (const d of deps) {
    if (d.ecosystem !== PRODUCT_ECOSYSTEM) {
      out.push(d);
      continue;
    }
    const row = byAlias.get(productAlias(d.name));
    if (row) out.push({ ...d, name: row.id, comparator: row.comparator });
    else unknown.push(d);
  }
  return { deps: out, unknown };
}
