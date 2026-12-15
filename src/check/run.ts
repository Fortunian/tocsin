// One check: load the candidate advisories for a set of dependencies, match
// each dependency against them, and answer the affected ones in a fixed order.
// Read-only over D1: one batch per check.
import type { Advisory, SeverityLabel } from "../schema/advisory";
import { matchAction } from "./action";
import {
  CANDIDATE_SQL,
  CHUNK_SIZE,
  FEED_CURSOR_SQL,
  GO_RUNTIME_CANDIDATE_SQL,
  PYPI_CANDIDATE_SQL,
  candidateKeys,
  lookupEcosystem,
  lookupName,
} from "./candidates";
import { COVERAGE_SQL, SOURCE_COVERAGE_SQL, coverageFor, heldFrom, nodeHoldStatement, type Coverage, type CoverageRows } from "./coverage";
import { goRuntimeView, isGoToolchainAdvisory, needsGoToolchainRows } from "./go-runtime";
import { matchAdvisory, supportsEcosystem, type MatchResult } from "./match";
import type { Dependency } from "./parsers";

export interface AffectedItem {
  dependency: Dependency;
  advisory_id: string;
  cve_ids: string[];
  severity: Advisory["severity"];
  exploited: boolean;
  fixed_in: string | null;
  action: string;
  url: string;
}

export interface CheckResult {
  checked: number;
  affected: AffectedItem[];
  skipped: object[];
  feed_cursor: number;
  // One entry per ecosystem of the checked dependencies (TCS-32).
  coverage: Coverage[];
}

const SEVERITY_RANK: Record<SeverityLabel, number> = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };

// Advisories and dependencies meet on the base ecosystem (a Debian:12
// dependency reads the Debian group); the matcher checks the release.
const groupKey = (ecosystem: string, component: string) => {
  const e = lookupEcosystem(ecosystem);
  return `${e}\u0000${lookupName(e, component)}`;
};

export async function runCheck(db: D1Database, deps: Dependency[], parseSkipped: object[]): Promise<CheckResult> {
  const skipped: object[] = [...parseSkipped];
  const checkedDeps: Dependency[] = [];
  // Product dependencies (TCS-124): the catalog id and comparator per checked dependency.
  const products = new Map<Dependency, { id: string; comparator: string }>();
  const productDeps = deps.filter((d) => d.ecosystem === PRODUCT_ECOSYSTEM);
  const resolved = productDeps.length > 0 ? await resolveProducts(db, productDeps.map((d) => d.name)) : new Map();
  for (const dep of deps) {
    if (dep.ecosystem === PRODUCT_ECOSYSTEM) {
      const p = resolved.get(productAlias(dep.name));
      if (!p) skipped.push({ dependency: dep, reason: "unknown_product" });
      else {
        checkedDeps.push(dep);
        products.set(dep, p);
      }
    } else if (supportsEcosystem(dep.ecosystem)) checkedDeps.push(dep);
    else skipped.push({ dependency: dep, reason: "unsupported_ecosystem" });
  }
  const lookupDep = (d: Dependency): Dependency => {
    const p = products.get(d);
    return p ? { ...d, name: p.id } : d;
  };

  // The cursor read goes first in the batch, so feed_cursor is never past an
  // advisory this check did not see.
  const { exact, pypi } = candidateKeys(checkedDeps.map(lookupDep));
  const stmts = [db.prepare(FEED_CURSOR_SQL)];
  for (const [sql, keys] of [[CANDIDATE_SQL, exact], [PYPI_CANDIDATE_SQL, pypi]] as const) {
    for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
      stmts.push(db.prepare(sql).bind(JSON.stringify(keys.slice(i, i + CHUNK_SIZE))));
    }
  }
  if (needsGoToolchainRows(checkedDeps)) stmts.push(db.prepare(GO_RUNTIME_CANDIDATE_SQL));
  // The two coverage reads ride the same batch: still one round trip. A check
  // with a node dependency also reads the node-runtime hold (TCS-109).
  stmts.push(db.prepare(COVERAGE_SQL), db.prepare(SOURCE_COVERAGE_SQL));
  const tail = checkedDeps.some((d) => d.ecosystem === "node") ? 3 : 2;
  if (tail === 3) stmts.push(nodeHoldStatement(db, new Date()));
  const results = await db.batch<{ c?: number; doc_json?: string }>(stmts);
  const [cursorRes, ...chunkRes] = results.slice(0, -tail);
  const [backfillRes, sourcesRes, holdRes] = results.slice(-tail);
  const feed_cursor = Number(cursorRes.results[0]?.c ?? 0);
  const coverage = coverageFor(
    checkedDeps.map((d) => d.ecosystem),
    { backfill: backfillRes.results, sources: sourcesRes.results, held: holdRes ? heldFrom(holdRes) : [] } as unknown as CoverageRows,
  );
  const partial = new Map(coverage.filter((c) => !c.complete).map((c) => [c.ecosystem, c]));

  const byKey = new Map<string, Advisory[]>();
  const seenIds = new Set<string>();
  for (const res of chunkRes) {
    for (const row of res.results) {
      const a = JSON.parse(row.doc_json as string) as Advisory;
      if (seenIds.has(a.id)) continue;
      seenIds.add(a.id);
      addCandidate(byKey, a);
      // The same row, read as the `go` runtime (TCS-40). Not a second advisory.
      if (isGoToolchainAdvisory(a)) addCandidate(byKey, goRuntimeView(a));
    }
  }

  const affected: AffectedItem[] = [];
  for (const dep of checkedDeps) {
    const product = products.get(dep);
    const key = lookupDep(dep);
    const candidates = byKey.get(groupKey(key.ecosystem, key.name)) ?? [];
    const skippedIds = new Map<string, string[]>();
    let hit = false;
    for (const a of candidates) {
      const r = product ? matchAdvisory(key, a, { comparator: product.comparator }) : matchAdvisory(dep, a);
      if (r.affected) {
        hit = true;
        affected.push(affectedItem(dep, a, r));
      } else if (r.skipped) {
        const ids = skippedIds.get(r.skipped) ?? [];
        ids.push(a.id);
        skippedIds.set(r.skipped, ids);
      }
    }
    for (const [reason, advisory_ids] of skippedIds) {
      skipped.push({ dependency: dep, reason, advisory_ids: advisory_ids.sort() });
    }
    // No finding and no other skip reason, in an ecosystem whose history is
    // not complete: not checked, so never reported as clean.
    const gap = partial.get(dep.ecosystem);
    if (gap && !hit && skippedIds.size === 0) skipped.push({ dependency: dep, reason: "partial_coverage", since: gap.since });
  }

  affected.sort(
    (x, y) =>
      SEVERITY_RANK[y.severity.label] - SEVERITY_RANK[x.severity.label] ||
      Number(y.exploited) - Number(x.exploited) ||
      cmp(x.advisory_id, y.advisory_id) ||
      cmp(x.dependency.name, y.dependency.name) ||
      cmp(x.dependency.version, y.dependency.version),
  );

  return { checked: checkedDeps.length, affected, skipped, feed_cursor, coverage };
}

/** One affected item: a dependency inside an advisory's ranges. The dependency match pass (TCS-37) builds the same item. */
export function affectedItem(dep: Dependency, a: Advisory, r: MatchResult): AffectedItem {
  return {
    dependency: dep,
    advisory_id: a.id,
    cve_ids: a.cve_ids,
    severity: a.severity,
    exploited: a.exploited,
    fixed_in: r.fixed_in ?? null,
    action: matchAction(a, r.fixed_in),
    url: a.sources[0].url,
  };
}

export const PRODUCT_ECOSYSTEM = "product";

// One read for every product name: product_aliases primary key (alias) plus
// product_catalog primary key (id) (tests/routes/check-plan.tcs-124.test.ts).
export const PRODUCT_RESOLVE_SQL =
  "SELECT a.alias, c.id, c.comparator FROM product_aliases a JOIN product_catalog c ON c.id = a.product_id " +
  "WHERE a.alias IN (SELECT value FROM json_each(?)) AND c.enabled = 1";

/** The alias form of a product name: trimmed and lowercased, as stored in product_aliases. */
export function productAlias(name: string): string {
  return name.trim().toLowerCase();
}

async function resolveProducts(db: D1Database, names: string[]): Promise<Map<string, { id: string; comparator: string }>> {
  const aliases = [...new Set(names.map(productAlias))];
  const out = new Map<string, { id: string; comparator: string }>();
  for (let i = 0; i < aliases.length; i += CHUNK_SIZE) {
    const { results } = await db
      .prepare(PRODUCT_RESOLVE_SQL)
      .bind(JSON.stringify(aliases.slice(i, i + CHUNK_SIZE)))
      .all<{ alias: string; id: string; comparator: string }>();
    for (const r of results) out.set(r.alias, { id: r.id, comparator: r.comparator });
  }
  return out;
}

function addCandidate(byKey: Map<string, Advisory[]>, a: Advisory): void {
  const k = groupKey(a.ecosystem, a.component);
  const list = byKey.get(k);
  if (list) list.push(a);
  else byKey.set(k, [a]);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
