// dotted: the comparator of a catalog product (TCS-124). A version is
// numeric dotted parts with an optional "v" prefix and an optional suffix:
// 1.25.3, v1.28.3, 9.8p1, 1.1.1w, 3.0.0-rc1. A missing part counts as 0, so
// 1.25 = 1.25.0. A suffix that starts with alpha, beta, rc, pre or dev (any
// case) sorts before the bare release; any other suffix (p1, w) sorts after
// it. Two suffixes compare by their alpha runs, then their numeric runs.
// Free text ("n/a", "unspecified", "<1.2") is not valid.
import type { Comparator } from "./types";

const DOTTED = /^v?(\d+(?:\.\d+)*)(?:[-.+]?([A-Za-z][A-Za-z0-9.]*))?$/;
const PRE = /^(alpha|beta|rc|pre|dev)/i;

interface Dotted {
  parts: number[];
  // -1: a pre-release suffix, 0: no suffix, 1: any other suffix.
  rank: number;
  suffix: string;
}

function parse(v: string): Dotted | null {
  const m = DOTTED.exec(v.trim());
  if (!m) return null;
  const suffix = (m[2] ?? "").toLowerCase();
  return { parts: m[1].split(".").map(Number), rank: suffix === "" ? 0 : PRE.test(suffix) ? -1 : 1, suffix };
}

const cmp = <T>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);

// The alpha and numeric runs of a suffix: "beta2" -> ["beta", 2].
function runs(s: string): (string | number)[] {
  return (s.match(/[a-z]+|\d+/g) ?? []).map((r) => (/^\d/.test(r) ? Number(r) : r));
}

function compareSuffix(a: string, b: string): number {
  const ra = runs(a);
  const rb = runs(b);
  for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
    if (ra[i] === undefined) return -1;
    if (rb[i] === undefined) return 1;
    const x = ra[i];
    const y = rb[i];
    if (typeof x !== typeof y) return typeof x === "number" ? -1 : 1;
    const c = cmp(x, y);
    if (c !== 0) return c;
  }
  return 0;
}

export function compareDotted(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) throw new Error(`invalid dotted version: ${pa ? b : a}`);
  for (let i = 0; i < Math.max(pa.parts.length, pb.parts.length); i++) {
    const c = cmp(pa.parts[i] ?? 0, pb.parts[i] ?? 0);
    if (c !== 0) return c;
  }
  if (pa.rank !== pb.rank) return cmp(pa.rank, pb.rank);
  return compareSuffix(pa.suffix, pb.suffix);
}

export const dottedComparator: Comparator = { valid: (v) => parse(v) !== null, compare: compareDotted };
