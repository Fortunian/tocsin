// Vendor products (cvelist product rows): dotted numeric versions with an
// optional `v` prefix and an optional letter/patch suffix (1.1.1w, 9.3p1).
// Missing parts are 0 (1.2 = 1.2.0). A bare release sorts before its suffixed
// builds; suffixes compare letters first, then the trailing number.
import type { Comparator } from "./types";

const DOTTED = /^v?(\d+(?:\.\d+)*)([a-z]+)?(\d+)?$/i;

interface Dotted {
  parts: number[];
  suffix: string;
  suffixNum: number;
}

export function parseDotted(v: string): Dotted | null {
  const m = DOTTED.exec(v.trim());
  if (!m) return null;
  return { parts: m[1].split(".").map(Number), suffix: (m[2] ?? "").toLowerCase(), suffixNum: m[3] === undefined ? -1 : Number(m[3]) };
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
  return cmp(pa.suffix, pb.suffix) || cmp(pa.suffixNum, pb.suffixNum);
}

export const dottedComparator: Comparator = { valid: (v) => parseDotted(v) !== null, compare: compareDotted };
