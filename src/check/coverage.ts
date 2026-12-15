import { NODE_DEFAULTS } from "../ingest/node-runtime";
import { POST_SQL } from "../ingest/node-runtime-posts";
import { baseEcosystem } from "../ingest/osv";

// Honest coverage (TCS-32): for each ecosystem of a check, since when Tocsin
// holds its advisories and whether that history is complete. A dependency
// with no finding in an incomplete ecosystem is reported as partial_coverage,
// never as clean.

// backfill has one row per OSV ecosystem and sources one row per source
// (docs/RETENTION.md): both reads are small, bounded full reads
// (tests/routes/backfill-plan.tcs-32.test.ts).
export const COVERAGE_SQL = "SELECT ecosystem, coverage_since, done_at FROM backfill";
export const SOURCE_COVERAGE_SQL = "SELECT id, coverage_since FROM sources WHERE enabled = 1";

// A security release that is pre-announced and not out yet (TCS-113). It is
// not a coverage gap. `post` is the last path segment of `url`.
export interface PendingRelease {
  post: string;
  url: string;
  published: string;
}

export interface Coverage {
  ecosystem: string;
  // The catalog id; present only on `product` entries (TCS-138: one per product).
  product?: string;
  since: string | null;
  complete: boolean;
  // Present only while a pending release exists.
  pending_release?: PendingRelease;
}

// The release state of one source (nodeHoldStatement): `held` is true when
// its coverage is held back (TCS-109: an abandoned or overdue node
// pre-announcement); `pending_release` names a pre-announcement inside its window.
export interface SourceHold {
  source: string;
  held: boolean;
  pending_release?: PendingRelease;
}

export interface CoverageRows {
  backfill: { ecosystem: string; coverage_since: string | null; done_at: string | null }[];
  sources: { id: string; coverage_since: string | null }[];
  // Absent: no source is held and none has a pending release.
  held?: SourceHold[];
  // The history state of each checked catalog product (TCS-138). Absent or
  // empty: no `product` entry.
  products?: { product: string; complete: boolean; since: string | null }[];
}

export type CoverageOwner = { table: "backfill"; key: string } | { table: "sources"; key: string };

// The row that holds the coverage of a check ecosystem. This maps names to
// code (which table and key), not a business value. OSV package ecosystems
// own their backfill row; the `go` runtime reads OSV `Go` toolchain rows
// (src/check/go-runtime.ts), so it follows the `Go` row; the other runtimes
// own their runtime source row. A release-scoped OS ecosystem (Debian:12)
// follows the backfill row of its base name (Debian).
const RUNTIME_SOURCES: Record<string, string> = {
  node: "node-runtime",
  php: "php-runtime",
  python: "python-runtime",
  deno: "deno-runtime",
  bun: "bun-runtime",
  // Vendor products (TCS-124) are read from the cvelist delta. That row only
  // says the delta runs; each product is complete only once its own history
  // is imported (TCS-138, productCoverage).
  product: "cvelist",
};

export function coverageOwner(ecosystem: string): CoverageOwner {
  if (ecosystem === "go") return { table: "backfill", key: "Go" };
  if (Object.hasOwn(RUNTIME_SOURCES, ecosystem)) return { table: "sources", key: RUNTIME_SOURCES[ecosystem] };
  return { table: "backfill", key: baseEcosystem(ecosystem) };
}

export const byEcosystem = (a: string, b: string) => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

// The release read of node-runtime (POST_SQL.nodeRelease), for the same
// batch as the coverage reads.
export function nodeHoldStatement(db: D1Database, now: Date): D1PreparedStatement {
  return db.prepare(POST_SQL.nodeRelease).bind(now.toISOString(), NODE_DEFAULTS.pre_announcement_max_days, NODE_DEFAULTS.abandoned_hold_days);
}

const lastSegment = (url: string) => url.split("/").filter((x) => x !== "").pop() ?? url;

// The node-runtime release state from the result of nodeHoldStatement: [] when
// it is neither held nor has a pending release.
export function heldFrom(res: D1Result): SourceHold[] {
  const r = res.results[0] as { pending: string | null; held: number | null } | undefined;
  if (!r) return [];
  const held = r.held === 1;
  const p = r.pending === null ? null : (JSON.parse(r.pending) as { url: string; published: string });
  if (!held && p === null) return [];
  return [{ source: "node-runtime", held, ...(p ? { pending_release: { post: lastSegment(p.url), url: p.url, published: p.published } } : {}) }];
}

const PRODUCT = "product";

// The `product` entries (TCS-138): one per catalog product, sorted by id. A
// product is complete only when its own history is imported AND the cvelist
// delta runs. The namespace-wide backfill row `product` is never read here.
// `since` is the product's own history start, else the delta start.
export function productCoverage(
  products: { product: string; complete: boolean; since: string | null }[],
  cvelist: { coverage_since: string | null } | undefined,
): Coverage[] {
  const delta = cvelist?.coverage_since ?? null;
  return [...products]
    .sort((a, b) => byEcosystem(a.product, b.product))
    .map((p) => ({ ecosystem: PRODUCT, product: p.product, since: p.since ?? delta, complete: p.complete && delta !== null }));
}

// One entry per distinct ecosystem, sorted. A backfill row is complete when
// it has done_at; a source row when it has coverage_since and is not held.
// No row: partial. A pending release is reported on its entry and does not
// make it partial. The `product` ecosystem gives one entry per product of
// `rows.products` (productCoverage), none when no product resolved.
export function coverageFor(ecosystems: string[], rows: CoverageRows): Coverage[] {
  const backfill = new Map(rows.backfill.map((r) => [r.ecosystem, r]));
  const sources = new Map(rows.sources.map((r) => [r.id, r]));
  const holds = new Map((rows.held ?? []).map((h) => [h.source, h]));
  return [...new Set(ecosystems)].sort(byEcosystem).flatMap((ecosystem): Coverage[] => {
    if (ecosystem === PRODUCT) return productCoverage(rows.products ?? [], sources.get(RUNTIME_SOURCES.product));
    const owner = coverageOwner(ecosystem);
    if (owner.table === "backfill") {
      const r = backfill.get(owner.key);
      return [{ ecosystem, since: r?.coverage_since ?? null, complete: r !== undefined && r.done_at !== null }];
    }
    const r = sources.get(owner.key);
    const hold = holds.get(owner.key);
    const c: Coverage = { ecosystem, since: r?.coverage_since ?? null, complete: r !== undefined && r.coverage_since !== null && !hold?.held };
    if (hold?.pending_release) c.pending_release = hold.pending_release;
    return [c];
  });
}
