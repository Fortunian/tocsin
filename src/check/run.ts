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
  PRODUCT_CANDIDATE_SQL,
  PRODUCT_RESOLVE_SQL,
  PYPI_CANDIDATE_SQL,
  candidateKeys,
  lookupEcosystem,
  lookupName,
} from "./candidates";
import { COVERAGE_SQL, PRODUCT_ECOSYSTEM, SOURCE_COVERAGE_SQL, coverageFor, heldFrom, nodeHoldStatement, type Coverage, type CoverageRows } from "./coverage";
import { goRuntimeView, isGoToolchainAdvisory, needsGoToolchainRows } from "./go-runtime";
import { NAMED_COMPARATORS, matchAdvisory, supportsEcosystem, type MatchResult } from "./match";
import type { Comparator } from "./match/types";
import type { Dependency } from "./parsers";
import { productAliasKey } from "../ingest/product-catalog";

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
  // Product dependencies (TCS-124) resolve through product_aliases first.
  const productDeps: Dependency[] = [];
  for (const dep of deps) {
    if (dep.ecosystem === PRODUCT_ECOSYSTEM) productDeps.push(dep);
    else if (supportsEcosystem(dep.ecosystem)) checkedDeps.push(dep);
    else skipped.push({ dependency: dep, reason: "unsupported_ecosystem" });
  }
  const aliases = [...new Set(productDeps.map((d) => productAliasKey(d.name)))];

  // The cursor read goes first in the batch, so feed_cursor is never past an
  // advisory this check did not see.
  const { exact, pypi } = candidateKeys(checkedDeps);
  const stmts = [db.prepare(FEED_CURSOR_SQL)];
  for (const [sql, keys] of [[CANDIDATE_SQL, exact], [PYPI_CANDIDATE_SQL, pypi]] as const) {
    for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
      stmts.push(db.prepare(sql).bind(JSON.stringify(keys.slice(i, i + CHUNK_SIZE))));
    }
  }
  if (needsGoToolchainRows(checkedDeps)) stmts.push(db.prepare(GO_RUNTIME_CANDIDATE_SQL));
  // Product reads: per chunk, the alias resolve and the product candidates.
  // They ride the same batch, so the check is still one round trip.
  const productStart = stmts.length;
  for (let i = 0; i < aliases.length; i += CHUNK_SIZE) {
    const chunk = JSON.stringify(aliases.slice(i, i + CHUNK_SIZE));
    stmts.push(db.prepare(PRODUCT_RESOLVE_SQL).bind(chunk), db.prepare(PRODUCT_CANDIDATE_SQL).bind(chunk));
  }
  const productEnd = stmts.length;
  // The two coverage reads ride the same batch: still one round trip. A check
  // with a node dependency also reads the node-runtime hold (TCS-109).
  stmts.push(db.prepare(COVERAGE_SQL), db.prepare(SOURCE_COVERAGE_SQL));
  const tail = checkedDeps.some((d) => d.ecosystem === "node") ? 3 : 2;
  if (tail === 3) stmts.push(nodeHoldStatement(db, new Date()));
  const results = await db.batch<{ c?: number; doc_json?: string }>(stmts);
  const [cursorRes, ...chunkRes] = results.slice(0, productStart);
  const [backfillRes, sourcesRes, holdRes] = results.slice(-tail);
  const feed_cursor = Number(cursorRes.results[0]?.c ?? 0);

  // alias -> catalog row. Statements alternate: resolve, candidates.
  const resolved = new Map<string, { product_id: string; comparator: string }>();
  for (let i = productStart; i < productEnd; i += 2) {
    for (const r of results[i].results as unknown as { alias: string; product_id: string; comparator: string }[]) resolved.set(r.alias, r);
    chunkRes.push(results[i + 1]);
  }
  // Each resolved product dependency is matched as {product, <catalog id>}
  // with the comparator its catalog row names. The affected item reports the
  // caller's own dependency.
  const productChecks: { dep: Dependency; key: Dependency; cmp: Comparator }[] = [];
  for (const dep of productDeps) {
    const hit = resolved.get(productAliasKey(dep.name));
    if (!hit) {
      skipped.push({ dependency: dep, reason: "unknown_product" });
      continue;
    }
    if (!Object.hasOwn(NAMED_COMPARATORS, hit.comparator)) {
      skipped.push({ dependency: dep, reason: "unsupported_ecosystem" });
      continue;
    }
    productChecks.push({ dep, key: { ecosystem: PRODUCT_ECOSYSTEM, name: hit.product_id, version: dep.version }, cmp: NAMED_COMPARATORS[hit.comparator] });
  }
  const coverage = coverageFor(
    [...checkedDeps.map((d) => d.ecosystem), ...productChecks.map((p) => p.key.ecosystem)],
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
  const toMatch = [
    ...checkedDeps.map((dep) => ({ dep, key: dep, cmp: undefined as Comparator | undefined })),
    ...productChecks,
  ];
  for (const { dep, key, cmp: comparator } of toMatch) {
    const candidates = byKey.get(groupKey(key.ecosystem, key.name)) ?? [];
    const skippedIds = new Map<string, string[]>();
    let hit = false;
    for (const a of candidates) {
      // An undefined comparator takes the ecosystem default (matchAdvisory).
      const r = matchAdvisory(key, a, comparator);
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

  return { checked: toMatch.length, affected, skipped, feed_cursor, coverage };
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

function addCandidate(byKey: Map<string, Advisory[]>, a: Advisory): void {
  const k = groupKey(a.ecosystem, a.component);
  const list = byKey.get(k);
  if (list) list.push(a);
  else byKey.set(k, [a]);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
