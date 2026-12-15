// Vendor products (cvelist product rows): dotted numeric versions with an
// optional `v` prefix, an optional pre-release tag (1.25.0rc1, 1.25.0-rc1,
// 2.0.0.beta2) and an optional post-release letter suffix (1.1.1w, 9.3p1).
// Missing parts are 0 (1.2 = 1.2.0). Order (TCS-140): numeric parts, then a
// pre-release sorts before no tag (M < alpha < beta < pre < rc, then the tag
// number), then a bare release sorts before its suffixed builds; suffixes
// compare letters first, then the trailing number.
import type { Comparator } from "./types";

// TCS-144: a Tomcat milestone M<N> (9.0.0.M1, 11.0.0-M1) ranks below alpha;
// a<N> and b<N> (1.25.0a1, 1.25.0b2) are alpha and beta. Each of the three
// needs its number, so 1.1.1a (OpenSSL letter release) stays a suffix.
const DOTTED = /^v?(\d+(?:\.\d+)*)(?:[-.]?(?:(alpha|beta|pre|rc)\.?(\d+)?|(m|a|b)(\d+)))?(?:([a-z]+)(\d+)?)?$/i;

// Pre-release tag rank. No tag ranks above every tag.
const PRE_RANK: Record<string, number> = { m: 0, alpha: 1, a: 1, beta: 2, b: 2, pre: 3, rc: 4 };
const NO_PRE = 5;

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
    pre: m[2] !== undefined ? PRE_RANK[m[2].toLowerCase()] : m[4] !== undefined ? PRE_RANK[m[4].toLowerCase()] : NO_PRE,
    preNum: m[3] !== undefined ? Number(m[3]) : m[5] !== undefined ? Number(m[5]) : 0,
    suffix: (m[6] ?? "").toLowerCase(),
    suffixNum: m[7] === undefined ? -1 : Number(m[7]),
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
