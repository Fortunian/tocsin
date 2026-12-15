// Types for the version range matcher. Pure data, no I/O.

// One dependency as a lockfile parser produces it.
// `comparator` is set only for ecosystem "product": the product_catalog row names it.
// `version_input` (TCS-140) is the text that was sent when a documented
// suffix was stripped from a product version; `version` is the stripped form.
export type Dependency = { ecosystem: string; name: string; version: string; comparator?: string; version_input?: string };

// Why a dependency could not be checked. A skipped result is not a clean "not affected".
// check_advisory (TCS-140): a product advisory with no readable range. The
// versions are only in the advisory text, so a person must read it.
export type SkipReason = "unsupported_ecosystem" | "invalid_version" | "invalid_range" | "check_advisory";

export type MatchResult = { affected: boolean; fixed_in?: string; skipped?: SkipReason };

// Version rules for one ecosystem. `compare` is only called on versions `valid` accepted.
export interface Comparator {
  valid(v: string): boolean;
  compare(a: string, b: string): number;
}
