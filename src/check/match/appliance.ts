// Network appliance versions (TCS-128). Each grammar is strict: anything else
// is invalid and the check reports invalid_version, never a guess.
// fortios: dotted numeric (7.4.3 < 7.4.10).
// iosxe: dotted numeric, optional one lowercase letter; bare < lettered (17.9.4 < 17.9.4a < 17.9.5).
// panos: dotted numeric, optional -hN hotfix; bare < -h1 (11.1.2-h3 < 11.1.2-h4 < 11.1.3).
import type { Comparator } from "./types";

const NUM = "(\\d+(?:\\.\\d+)*)";
const FORTIOS = new RegExp(`^${NUM}$`);
const IOSXE = new RegExp(`^${NUM}([a-z])?$`);
const PANOS = new RegExp(`^${NUM}(?:-h(\\d+))?$`);

const cmp = <T>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);

function compareParts(a: number[], b: number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = cmp(a[i] ?? 0, b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function build(re: RegExp, tail: (m: RegExpExecArray) => string | number, name: string): Comparator {
  const parse = (v: string) => {
    const m = re.exec(v);
    if (!m) throw new Error(`invalid ${name} version: ${v}`);
    return { parts: m[1].split(".").map(Number), tail: tail(m) };
  };
  return {
    valid: (v) => re.test(v),
    compare: (a, b) => {
      const pa = parse(a);
      const pb = parse(b);
      return compareParts(pa.parts, pb.parts) || cmp(pa.tail, pb.tail);
    },
  };
}

export const fortiosComparator = build(FORTIOS, () => 0, "fortios");
export const iosxeComparator = build(IOSXE, (m) => m[2] ?? "", "iosxe");
export const panosComparator = build(PANOS, (m) => (m[2] === undefined ? -1 : Number(m[2])), "panos");
