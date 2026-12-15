// Dotted: vendor product versions (nginx 1.25.3, OpenSSH 9.6p1, OpenSSL 1.1.1w).
// A version starts with a digit and holds digits, letters and . - _ + separators.
// Digit runs compare as numbers, letter runs as text; a missing part counts as 0,
// so 1.0 equals 1.0.0, and a letter run sorts after the end (1.1.1w > 1.1.1).
import type { Comparator } from "./types";

const VALID = /^\d[0-9A-Za-z]*(?:[.\-_+][0-9A-Za-z]+)*$/;

export function validDotted(v: string): boolean {
  return VALID.test(v.trim());
}

function tokens(v: string): Array<number | string> {
  return (v.trim().match(/\d+|[A-Za-z]+/g) ?? []).map((t) => (/^\d/.test(t) ? Number(t) : t.toLowerCase()));
}

export function compareDotted(a: string, b: string): number {
  if (!validDotted(a) || !validDotted(b)) throw new Error(`invalid dotted version: ${validDotted(a) ? b : a}`);
  const ta = tokens(a);
  const tb = tokens(b);
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const x = ta[i] ?? 0;
    const y = tb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    if (typeof x === "string" && typeof y === "string") return x < y ? -1 : 1;
    if (x === 0 && typeof y === "string") return -1;
    if (y === 0 && typeof x === "string") return 1;
    return typeof x === "number" ? 1 : -1;
  }
  return 0;
}

export const dottedComparator: Comparator = { valid: validDotted, compare: compareDotted };
