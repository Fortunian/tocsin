// Vendor-product dependencies (TCS-124). A dependency of ecosystem "product"
// names a product by any alias in product_aliases. One indexed read resolves
// every name of a check: the alias primary key, then the catalog primary key.
import { comparatorByName, type Dependency } from "./match";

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

// The only suffixes a product version may lose (TCS-140). Each is a packaging
// or edition mark, not a part of the upstream version. A strip runs only for
// the `dotted` comparator, only when the version as sent does not parse, and
// at most once. Every test is a plain string scan: linear on any input.
export interface DocumentedStrip {
  doc: string;
  // The index where the suffix starts, or -1 when this entry does not apply.
  at(v: string): number;
}

const DISTRO_MARK = /ubuntu|deb|el\d|fc\d|pgdg/i;

// A cut part that holds a pre-release or snapshot tag is part of the version
// (TCS-144): 2.4.0-0.1.rc1.el9, 1.25.0~dev-1, 5.0~git20240101-1, 3.12.0~b1.
// a<N> and b<N> count only after a non-letter, so "ubuntu1" and "deb12" do not.
const PRE_RELEASE_TAG = /rc|alpha|beta|pre|dev|git|(?:^|[^a-z])[ab]\d/i;
// The only tilde suffixes that are cut: Debian backport and distro builds.
const TILDE_CUT = /^~(?:bpo|deb|ubuntu)/i;
// A Debian tilde that opens a pre-release tag: 2.4.0~rc2 sorts before 2.4.0.
const TILDE_PRE_RELEASE = /~(?=(?:alpha|beta|pre|rc|[ab]\d))/gi;

export const DOCUMENTED_STRIPS: readonly DocumentedStrip[] = [
  {
    // Debian, Ubuntu, RHEL, Fedora and PGDG package revision: 1.24.0-1ubuntu1, 1.24.0-1~deb12u1, 8.0.36-1.el9, 16.1-1.pgdg120+1.
    doc: "distro revision: '-' then a digit, holding ubuntu, deb, el<N>, fc<N> or pgdg",
    at: (v) => {
      const i = v.indexOf("-");
      return i > 0 && /\d/.test(v.charAt(i + 1)) && DISTRO_MARK.test(v.slice(i + 1)) && !PRE_RELEASE_TAG.test(v.slice(i + 1)) ? i : -1;
    },
  },
  {
    // Alpine package revision: 1.24.0-r0.
    doc: "Alpine revision: a final '-r<N>'",
    at: (v) => {
      const i = v.lastIndexOf("-");
      return i > 0 && /^-r\d+$/.test(v.slice(i)) ? i : -1;
    },
  },
  {
    // Debian backport tilde: 1.24.0~bpo12. A tilde suffix that holds a
    // pre-release tag (2.4.0~rc2) is part of the version and is never cut:
    // normalizeProductVersion rewrites it to the dotted tag first.
    doc: "Debian tilde suffix: '~bpo', '~deb' or '~ubuntu' and everything after it, when it holds no pre-release tag",
    at: (v) => {
      const i = v.indexOf("~");
      return i > 0 && TILDE_CUT.test(v.slice(i)) && !PRE_RELEASE_TAG.test(v.slice(i)) ? i : -1;
    },
  },
  {
    // Debian and Ubuntu security build: 2.4.57+deb12u2, 1.18.0+ubuntu1.
    doc: "Debian or Ubuntu build: '+deb...' or '+ubuntu...'",
    at: (v) => {
      const i = v.indexOf("+");
      return i > 0 && /^\+(?:deb|ubuntu)/i.test(v.slice(i)) ? i : -1;
    },
  },
  {
    // Vendor edition: Vault 1.15.0+ent or -ent, GitLab 16.5.1-ee or -ce, MariaDB 10.11.6-MariaDB.
    doc: "edition: a final '+ent', '-ent', '-ee', '-ce' or '-MariaDB'",
    at: (v) => {
      const i = Math.max(v.lastIndexOf("-"), v.lastIndexOf("+"));
      return i > 0 && /^(?:\+ent|-ent|-ee|-ce|-mariadb)$/i.test(v.slice(i)) ? i : -1;
    },
  },
];

/**
 * The version a product check uses. The comparator reads the version as sent,
 * or (dotted only) the version with one documented suffix stripped. Null when
 * neither parses: the caller reports `invalid_version`. An unknown comparator
 * name keeps the version; the matcher then answers `unsupported_ecosystem`.
 */
export function normalizeProductVersion(version: string, comparatorName: string): { version: string; stripped: boolean } | null {
  const cmp = comparatorByName(comparatorName);
  if (!cmp || cmp.valid(version)) return { version, stripped: false };
  if (comparatorName !== "dotted") return null;
  // A Debian pre-release tilde keeps its tag: 2.4.0~rc2 -> 2.4.0rc2. Cutting
  // it would turn a vulnerable pre-release into the fixed release.
  const v = version.replace(TILDE_PRE_RELEASE, "");
  if (v !== version && cmp.valid(v)) return { version: v, stripped: true };
  for (const s of DOCUMENTED_STRIPS) {
    const i = s.at(v);
    if (i <= 0) continue;
    const out = v.slice(0, i);
    if (cmp.valid(out)) return { version: out, stripped: true };
  }
  return null;
}

/**
 * Resolve product dependencies to their catalog id (the candidate component
 * "vendor:product") and comparator, and validate each version with that
 * comparator (TCS-140). Other dependencies pass unchanged. An unknown name is
 * returned in `unknown`; a version the comparator cannot read, even after a
 * documented strip, is returned in `invalid` as sent, with its comparator. A
 * stripped dependency carries the stripped `version` and the sent
 * `version_input`. `history` has one entry per resolved and valid catalog id,
 * deduped, in first-seen order (TCS-138).
 */
export async function resolveProducts(
  db: D1Database,
  deps: Dependency[],
): Promise<{ deps: Dependency[]; unknown: Dependency[]; invalid: Dependency[]; history: ProductHistory[] }> {
  const aliases = [...new Set(deps.filter((d) => d.ecosystem === PRODUCT_ECOSYSTEM).map((d) => productAlias(d.name)))];
  if (aliases.length === 0) return { deps, unknown: [], invalid: [], history: [] };
  const { results } = await db
    .prepare(PRODUCT_ALIAS_SQL)
    .bind(JSON.stringify(aliases))
    .all<{ alias: string; id: string; comparator: string; history_complete: number | null; coverage_since: string | null }>();
  const byAlias = new Map(results.map((r) => [r.alias, r]));
  const out: Dependency[] = [];
  const unknown: Dependency[] = [];
  const invalid: Dependency[] = [];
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
    const v = normalizeProductVersion(d.version, row.comparator);
    if (!v) {
      invalid.push({ ...d, comparator: row.comparator });
      continue;
    }
    if (v.stripped) out.push({ ...d, name: row.id, comparator: row.comparator, version: v.version, version_input: d.version });
    else out.push({ ...d, name: row.id, comparator: row.comparator });
    if (!history.has(row.id)) history.set(row.id, { product: row.id, complete: row.history_complete === 1, since: row.coverage_since ?? null });
  }
  return { deps: out, unknown, invalid, history: [...history.values()] };
}

// The one writer of product_catalog.history_complete (TCS-138). The product
// history import calls it after the last batch of a product; `since` is the
// oldest date that import covers. Primary key update.
export const PRODUCT_HISTORY_DONE_SQL = "UPDATE product_catalog SET history_complete = 1, coverage_since = ? WHERE id = ?";

// The import route's form of the same write (TCS-144), one statement after the
// final batch: every enabled product with at least 1 cvelist advisory and at
// least 1 CNA alias ("vendor|product" or a cpe key "vendor:product" other than
// its own id) is marked complete, since its oldest cvelist advisory. A product
// with 0 imported rows is never marked. Reads: product_catalog (under 200
// rows), idx_product_aliases_product_id, idx_advisories_component_ecosystem,
// and idx_advisory_sources_advisory_id for the source test of each advisory.
export const PRODUCT_HISTORY_DONE_ALL_SQL = `UPDATE product_catalog AS c SET history_complete = 1,
  coverage_since = (SELECT MIN(a.published_at) FROM advisories a WHERE a.component = c.id AND a.ecosystem = 'product'
    AND EXISTS (SELECT 1 FROM advisory_sources s WHERE s.advisory_id = a.id AND s.source = 'cvelist'))
WHERE c.enabled = 1
  AND EXISTS (SELECT 1 FROM product_aliases p WHERE p.product_id = c.id AND (instr(p.alias, '|') > 0 OR (instr(p.alias, ':') > 0 AND p.alias <> c.id)))
  AND EXISTS (SELECT 1 FROM advisories a WHERE a.component = c.id AND a.ecosystem = 'product'
    AND EXISTS (SELECT 1 FROM advisory_sources s WHERE s.advisory_id = a.id AND s.source = 'cvelist'))`;

export async function markProductHistoryComplete(db: D1Database, productId: string, since: string): Promise<void> {
  await db.prepare(PRODUCT_HISTORY_DONE_SQL).bind(since, productId).run();
}
