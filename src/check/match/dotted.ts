// Vendor products (cvelist product rows): dotted numeric versions with an
// optional `v` prefix, an optional pre-release tag (1.25.0rc1, 1.25.0-rc1,
// 2.0.0.beta2) and an optional post-release letter suffix (1.1.1w, 9.3p1).
// Missing parts are 0 (1.2 = 1.2.0). Order (TCS-140): numeric parts, then a
// pre-release sorts before no tag (alpha < beta < pre < rc, then the tag
// number), then a bare release sorts before its suffixed builds; suffixes
// compare letters first, then the trailing number.
import type { Comparator } from "./types";

const DOTTED = /^v?(\d+(?:\.\d+)*)(?:[-.]?(alpha|beta|pre|rc)\.?(\d+)?)?(?:([a-z]+)(\d+)?)?$/i;

// Pre-release tag rank. No tag ranks above every tag.
const PRE_RANK: Record<string, number> = { alpha: 0, beta: 1, pre: 2, rc: 3 };
const NO_PRE = 4;

interface Dotted {
  parts: number[];
  pre: number;
  preNum: number;
  suffix: string;
  suffixNum: number;
}

export function parseDotted(v: string): Dotted | null {
  const m = DOTTED.exec(v.trim());
  if (!m) return null;
  return {
    parts: m[1].split(".").map(Number),
    pre: m[2] === undefined ? NO_PRE : PRE_RANK[m[2].toLowerCase()],
    preNum: m[3] === undefined ? 0 : Number(m[3]),
    suffix: (m[4] ?? "").toLowerCase(),
    suffixNum: m[5] === undefined ? -1 : Number(m[5]),
  };
}

const cmp = <T>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);

export function compareDotted(a: string, b: string): number {
  const pa = parseDotted(a);
  const pb = parseDotted(b);
  if (!pa || !pb) throw new Error(`invalid dotted version: ${pa ? b : a}`);
  const n = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < n; i++) {
    const d = cmp(pa.parts[i] ?? 0, pb.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  return cmp(pa.pre, pb.pre) || cmp(pa.preNum, pb.preNum) || cmp(pa.suffix, pb.suffix) || cmp(pa.suffixNum, pb.suffixNum);
}

export const dottedComparator: Comparator = { valid: (v) => parseDotted(v) !== null, compare: compareDotted };
