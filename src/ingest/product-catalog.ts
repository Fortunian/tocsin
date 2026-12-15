// TCS-124: the product catalog (migration 0039). product_catalog holds one row
// per product we watch (id = the CPE "vendor:product"). product_aliases maps
// every name that resolves to a product: the catalog id, the names a user
// types ("postgres", "httpd", "k8s"), and one CNA pair alias
// "<cna vendor>|<cna product>" per real CVE record read. Every alias is stored
// in productAliasKey form, and every lookup uses the same function (D17).
//
// family and comparator have no CHECK list in the migration, because the sets
// grow. They are validated here.

export const FAMILIES = ["software", "appliance", "os"] as const;
export type Family = (typeof FAMILIES)[number];

export function isFamily(v: string): v is Family {
  return (FAMILIES as readonly string[]).includes(v);
}

// The comparator names a catalog row may store. Each name maps to one
// version comparator of src/check/match/.
export const COMPARATOR_NAMES = ["dotted"] as const;
export type ComparatorName = (typeof COMPARATOR_NAMES)[number];

export function isComparatorName(v: string): v is ComparatorName {
  return (COMPARATOR_NAMES as readonly string[]).includes(v);
}

// The one normal form of an alias, at write and at lookup: trimmed, lowercased.
export function productAliasKey(s: string): string {
  return s.trim().toLowerCase();
}

// The alias of a CVE 5 CNA affected entry: "<vendor>|<product>", each part in
// productAliasKey form. A CNA entry resolves only through this exact pair (or a
// CPE that is a catalog id), never through its product name alone.
export function cnaPairKey(vendor: string, product: string): string {
  return `${productAliasKey(vendor)}|${productAliasKey(product)}`;
}

export const PRODUCT_SQL = {
  // Bind: a JSON array of alias keys (productAliasKey or cnaPairKey form).
  // One indexed read: the alias PK seek, then the catalog PK seek. A disabled
  // catalog row resolves to nothing. display_name is the name the action
  // sentence of a product advisory uses.
  // The request keys drive the join: CROSS JOIN fixes the order (SQLite never
  // reorders it), so each key is one alias PK seek and one catalog PK seek,
  // with and without ANALYZE. A plain JOIN with "alias IN (...)" lets the
  // planner scan the alias or catalog table once sqlite_stat1 exists
  // (tests/routes/check-plan.tcs-124.test.ts). DISTINCT keeps one row per alias.
  resolveAliases:
    "SELECT a.alias, a.product_id, c.comparator, c.display_name FROM (SELECT DISTINCT value FROM json_each(?)) k " +
    "CROSS JOIN product_aliases a ON a.alias = k.value CROSS JOIN product_catalog c ON c.id = a.product_id WHERE c.enabled = 1",
} as const;
