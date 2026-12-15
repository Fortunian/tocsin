// Network appliance firmware versions (TCS-128). Each grammar is strict:
// anything else is not valid, so the matcher reports invalid_version.
// Missing numeric parts are 0 (7.4 = 7.4.0), as in dotted.ts.
import type { Comparator } from "./types";

interface Parsed {
  parts: number[];
  suffix: number;
}

const cmp = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);

function compareParsed(pa: Parsed, pb: Parsed): number {
  const n = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < n; i++) {
    const d = cmp(pa.parts[i] ?? 0, pb.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  return cmp(pa.suffix, pb.suffix);
}

function make(re: RegExp, suffix: (m: RegExpExecArray) => number): Comparator {
  const parse = (v: string): Parsed | null => {
    const m = re.exec(v.trim());
    return m ? { parts: m[1].split(".").map(Number), suffix: suffix(m) } : null;
  };
  return {
    valid: (v) => parse(v) !== null,
    compare: (a, b) => {
      const pa = parse(a);
      const pb = parse(b);
      if (!pa || !pb) throw new Error(`invalid appliance version: ${pa ? b : a}`);
      return compareParsed(pa, pb);
    },
  };
}

// FortiOS, FortiManager, FortiProxy: 7.4.3 < 7.4.10.
export const fortiosComparator = make(/^(\d+(?:\.\d+)*)$/, () => 0);

// Cisco IOS XE and ASA: numeric parts, then one optional lowercase letter. 17.9.4 < 17.9.4a < 17.9.5.
export const iosxeComparator = make(/^(\d+(?:\.\d+)*)([a-z])?$/, (m) => (m[2] ? m[2].charCodeAt(0) - 96 : 0));

// PAN-OS and GlobalProtect: numeric parts, then an optional -hN hotfix. 11.1.2 < 11.1.2-h3 < 11.1.3.
export const panosComparator = make(/^(\d+(?:\.\d+)*)(?:-h(\d+))?$/, (m) => (m[2] ? Number(m[2]) : 0));
