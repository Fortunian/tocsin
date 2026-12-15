// Maps one CVE JSON 5 record (cvelistV5) to product advisories (TCS-124).
// Pure functions, no I/O: the caller resolves the record's keys first
// (recordKeys -> PRODUCT_SQL.resolveAliases) and passes the result in.
//
// Rules:
// - Only containers.cna.affected[] entries are read. An entry counts when one
//   of its versions has status "affected", or its defaultStatus is "affected"
//   (then a list of only "unaffected" versions gives the gaps between them,
//   see rangesOfUnaffected).
// - An entry resolves to a catalog product only through its exact pair alias
//   "<vendor>|<product>" (cnaPairKey) or through a cpes[] entry whose CPE
//   vendor:product is an alias (the catalog id). Never through the product
//   name alone (plan ASSUMPTIONS A7).
// - One doc per CVE and product. The entries of one product merge into it.
//   source_id is "<CVE>|<vendor:product>".
// - Ranges, OSV shape: version + lessThan -> {introduced, fixed};
//   version + lessThanOrEqual -> {introduced, last_affected}; version alone ->
//   {introduced: v, last_affected: v}; version "0" or "*" -> from the
//   beginning; lessThan "*" -> no upper bound. changes[] are read in order, as
//   the CVE 5 schema defines them: a change to "unaffected" closes the range
//   with `fixed`, a change back to "affected" opens a new one. Exception: a
//   run of 2 or more "unaffected" changes is one fix per release line (see
//   branchRanges), not one timeline.
// - A bound that the product's comparator does not accept is kept raw in its
//   slot, with a warning (plan ASSUMPTIONS A6). The matcher then reports
//   invalid_range: "may affect you, check the advisory". The record is never
//   dropped.
// - A REJECTED record makes no doc (plan ASSUMPTIONS A11).
import type { Comparator } from "../check/match/types";
import type { AffectedRange, SeverityLabel } from "../schema/advisory";
import { labelFromScore } from "../schema/severity";
import { CvelistFormatError } from "./cvelist-client";
import { lineLabels, NO_FIX, osvAction } from "./osv-action";
import { cnaPairKey, productAliasKey } from "./product-catalog";
import { isoUtc, oneLine } from "./runtime-text";
import type { AdvisoryInput } from "./types";
import type { SourceKey } from "./upsert";

export const CVELIST_SOURCE = "cvelist";
export const FREE_TEXT_ACTION = "Check the advisory: the affected versions are not machine-readable.";

export interface ResolvedProduct {
  product_id: string;
  comparator: string;
  display_name: string;
}

// The product the CNA named, as the record names it. The advisory schema
// field `product` (plan T6) carries it.
export interface ProductRef {
  vendor: string;
  product: string;
  cpe?: string;
}

export interface ProductDoc {
  doc: AdvisoryInput;
  key: SourceKey;
  product: ProductRef;
}

export interface NormalizedRecord {
  cveId: string;
  rejected: boolean;
  docs: ProductDoc[];
  warnings: string[];
}

interface CveVersion {
  version?: unknown;
  status?: unknown;
  lessThan?: unknown;
  lessThanOrEqual?: unknown;
  changes?: unknown;
}

interface CnaAffected {
  vendor?: unknown;
  product?: unknown;
  cpes?: unknown;
  versions?: unknown;
  defaultStatus?: unknown;
}

interface Container {
  affected?: unknown;
  metrics?: unknown;
  descriptions?: unknown;
  references?: unknown;
  title?: unknown;
}

interface CveRecord {
  cveMetadata?: { cveId?: unknown; state?: unknown; datePublished?: unknown; dateUpdated?: unknown; dateReserved?: unknown };
  containers?: { cna?: Container; adp?: unknown };
}

const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

// "cpe:2.3:a:openssl:openssl:*:..." or "cpe:/a:openssl:openssl" -> "openssl:openssl".
export function cpeProductId(cpe: string): string | undefined {
  const parts = cpe.split(":");
  const [v, p] = cpe.startsWith("cpe:2.3:") ? [parts[3], parts[4]] : cpe.startsWith("cpe:/") ? [parts[2], parts[3]] : [undefined, undefined];
  if (!v || !p || v === "*" || p === "*") return undefined;
  return `${productAliasKey(v)}:${productAliasKey(p)}`;
}

function entries(record: CveRecord): CnaAffected[] {
  return arr(record.containers?.cna?.affected).filter((e): e is CnaAffected => e !== null && typeof e === "object");
}

function isAffectedEntry(e: CnaAffected): boolean {
  if (e.defaultStatus === "affected") return true;
  return arr(e.versions).some((v) => (v as CveVersion | null)?.status === "affected");
}

function pairOf(e: CnaAffected): string | undefined {
  const vendor = str(e.vendor);
  const product = str(e.product);
  return vendor !== undefined && product !== undefined ? cnaPairKey(vendor, product) : undefined;
}

function cpesOf(e: CnaAffected): string[] {
  return arr(e.cpes).filter((c): c is string => typeof c === "string");
}

// Every alias key one record can resolve through: the pair alias and the CPE
// catalog ids of each affected entry. The caller resolves them in one read.
export function recordKeys(record: unknown): string[] {
  const keys = new Set<string>();
  for (const e of entries(record as CveRecord)) {
    if (!isAffectedEntry(e)) continue;
    const pair = pairOf(e);
    if (pair !== undefined) keys.add(pair);
    for (const c of cpesOf(e)) {
      const id = cpeProductId(c);
      if (id !== undefined) keys.add(id);
    }
  }
  return [...keys];
}

function resolveEntry(e: CnaAffected, resolved: ReadonlyMap<string, ResolvedProduct>): { hit: ResolvedProduct; cpe?: string } | undefined {
  const pair = pairOf(e);
  const byPair = pair === undefined ? undefined : resolved.get(pair);
  const cpes = cpesOf(e);
  const matchingCpe = (id: string) => cpes.find((c) => cpeProductId(c) === id);
  if (byPair) {
    const cpe = matchingCpe(byPair.product_id);
    return cpe === undefined ? { hit: byPair } : { hit: byPair, cpe };
  }
  for (const c of cpes) {
    const id = cpeProductId(c);
    const hit = id === undefined ? undefined : resolved.get(id);
    if (hit && hit.product_id === id) return { hit, cpe: c };
  }
  return undefined;
}

const OPEN = new Set(["*", ""]);

function lowerBound(v: string | undefined): string {
  return v === undefined || OPEN.has(v.trim()) || v.trim() === "0" ? "0" : v;
}

// The numeric dotted prefix of a version ("1.27.1" -> [1, 27, 1]).
function numericPrefix(v: string): number[] {
  return (/^\d+(?:\.\d+)*/.exec(v.trim())?.[0] ?? "").split(".").filter((p) => p !== "").map(Number);
}

function compareNumericPrefix(a: string, b: string): number {
  const pa = numericPrefix(a);
  const pb = numericPrefix(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// The first version of the line after `label`: "1.26" -> "1.27.0", "6" -> "7.0".
function nextLineStart(label: string): string {
  const parts = label.split(".").map(Number);
  parts[parts.length - 1] += 1;
  return [...parts, 0].join(".");
}

// A run of 2 or more "unaffected" changes with no "affected" change between
// them. F5 writes every nginx record this way: version 1.5.13, lessThan "*",
// changes 1.26.2 and 1.27.1 "unaffected" means 1.26.2 fixes the 1.26 line and
// 1.27.1 fixes the 1.27 line, so 1.27.0 is affected. Read as one timeline,
// 1.27.0 would read as not affected: a false negative. So the open range ends
// at the lowest fix, and each higher fix adds a range from the start of the
// line after the previous fix's line up to that fix. The lines are the labels
// osvAction names in the action text. When the lines cannot be read, one
// range runs to the highest fix: a false positive on a fixed line is safer
// than a false negative.
function branchRanges(introduced: string, fixes: string[]): AffectedRange[] {
  const sorted = [...fixes].sort(compareNumericPrefix);
  const labels = lineLabels(sorted, 1) ?? lineLabels(sorted, 2);
  if (!labels) return [{ introduced, fixed: sorted[sorted.length - 1] }];
  const out: AffectedRange[] = [{ introduced, fixed: sorted[0] }];
  for (let i = 1; i < sorted.length; i++) out.push({ introduced: nextLineStart(labels[i - 1]), fixed: sorted[i] });
  return out;
}

// An entry with defaultStatus "affected" that lists only "unaffected"
// versions: every version is affected except the listed spans. Jenkins writes
// every record this way, for example CVE-2024-23897: 0 lessThan 1.606,
// 2.426.3 lessThan "2.426.*", 2.442 lessThan "*", all "unaffected". The
// affected ranges are the gaps between the spans, and the start of each span
// after a gap is a fixed version. lessThan "<line>.*" ends the span at the
// start of the next line. A span that ends with lessThanOrEqual E starts the
// next gap at E, so E itself reads as affected: a false positive is safer than
// a false negative. A single unaffected version with no bound cannot be
// placed, and a bound the comparator does not accept cannot be ordered: in
// both cases the spans are kept raw, so the matcher reports invalid_range
// ("check the advisory") and the record is never dropped.
export function rangesOfUnaffected(versions: CveVersion[], cmp: Comparator | undefined): { ranges: AffectedRange[]; fixed: string[] } {
  const spans: { start: string; end?: string; raw: string }[] = [];
  let placeable = cmp !== undefined;
  for (const v of versions) {
    if (v.status !== "unaffected") continue;
    const start = lowerBound(str(v.version));
    const bound = (str(v.lessThan) ?? str(v.lessThanOrEqual))?.trim();
    if (bound === undefined) {
      placeable = false;
      spans.push({ start, raw: start });
      continue;
    }
    let end: string | undefined = bound;
    if (OPEN.has(bound)) end = undefined;
    else if (bound.endsWith(".*") && /^\d+(?:\.\d+)*$/.test(bound.slice(0, -2))) end = nextLineStart(bound.slice(0, -2));
    if (!cmp || !cmp.valid(start) || (end !== undefined && !cmp.valid(end))) placeable = false;
    spans.push({ start, end, raw: bound });
  }
  if (!placeable || !cmp) return { ranges: spans.map((s) => ({ introduced: s.start, fixed: s.raw })), fixed: [] };

  const ranges: AffectedRange[] = [];
  const fixed: string[] = [];
  // The start of the current affected gap; undefined after a span with no end.
  let gap: string | undefined = "0";
  for (const s of [...spans].sort((a, b) => cmp.compare(a.start, b.start))) {
    if (gap === undefined) break;
    if (cmp.compare(s.start, gap) > 0) {
      ranges.push({ introduced: gap, fixed: s.start });
      fixed.push(s.start);
    }
    if (s.end === undefined) gap = undefined;
    else if (cmp.compare(s.end, gap) > 0) gap = s.end;
  }
  if (gap !== undefined) ranges.push({ introduced: gap });
  return { ranges, fixed };
}

// The ranges and fixed versions of one affected version entry.
export function rangesOfVersion(v: CveVersion): { ranges: AffectedRange[]; fixed: string[] } {
  const start = str(v.version);
  const lessThan = str(v.lessThan);
  const lessThanOrEqual = str(v.lessThanOrEqual);
  const changes = arr(v.changes)
    .map((c) => c as { at?: unknown; status?: unknown } | null)
    .filter((c): c is { at: string; status: string } => typeof c?.at === "string" && typeof c?.status === "string");
  const ranges: AffectedRange[] = [];
  const fixed: string[] = [];

  // A single version with no bound and no change.
  if (lessThan === undefined && lessThanOrEqual === undefined && changes.length === 0) {
    const lo = lowerBound(start);
    ranges.push(lo === "0" ? { introduced: "0" } : { introduced: lo, last_affected: lo });
    return { ranges, fixed };
  }

  let open: AffectedRange | undefined = { introduced: lowerBound(start) };
  for (let i = 0; i < changes.length; ) {
    if (changes[i].status !== "unaffected") {
      if (changes[i].status === "affected" && !open) open = { introduced: changes[i].at };
      i++;
      continue;
    }
    const run: string[] = [];
    for (; i < changes.length && changes[i].status === "unaffected"; i++) run.push(changes[i].at);
    fixed.push(...run);
    if (open) {
      ranges.push(...(run.length === 1 ? [{ ...open, fixed: run[0] }] : branchRanges(open.introduced ?? "0", run)));
      open = undefined;
    }
  }
  if (open) {
    if (lessThan !== undefined && !OPEN.has(lessThan.trim())) {
      ranges.push({ ...open, fixed: lessThan });
      fixed.push(lessThan);
    } else if (lessThanOrEqual !== undefined && !OPEN.has(lessThanOrEqual.trim())) {
      ranges.push({ ...open, last_affected: lessThanOrEqual });
    } else {
      ranges.push(open);
    }
  }
  return { ranges, fixed };
}

function boundsValid(r: AffectedRange, cmp: Comparator | undefined): boolean {
  for (const b of [r.introduced === "0" ? undefined : r.introduced, r.fixed, r.last_affected]) {
    if (b === undefined) continue;
    if (!cmp || !cmp.valid(b)) return false;
  }
  return true;
}

const SCORE_KEYS = ["cvssV4_0", "cvssV3_1", "cvssV3_0"] as const;

function scoreOf(containers: Container[]): number | undefined {
  for (const c of containers) {
    const metrics = arr(c.metrics);
    for (const k of SCORE_KEYS) {
      for (const m of metrics) {
        const s = (m as Record<string, { baseScore?: unknown } | undefined> | null)?.[k]?.baseScore;
        if (typeof s === "number" && s >= 0 && s <= 10) return s;
      }
    }
  }
  return undefined;
}

function severityOf(record: CveRecord): { score?: number; label: SeverityLabel } {
  const cna = record.containers?.cna;
  const adp = arr(record.containers?.adp).filter((a): a is Container => a !== null && typeof a === "object");
  const score = scoreOf([...(cna ? [cna] : []), ...adp]);
  return score === undefined ? { label: "unknown" } : { score, label: labelFromScore(score) };
}

function summaryOf(cna: Container | undefined, cveId: string, displayName: string): string {
  for (const d of arr(cna?.descriptions)) {
    const { lang, value } = (d ?? {}) as { lang?: unknown; value?: unknown };
    if (typeof lang === "string" && lang.toLowerCase().startsWith("en") && typeof value === "string" && oneLine(value) !== "") return oneLine(value);
  }
  const title = str(cna?.title);
  if (title !== undefined && oneLine(title) !== "") return oneLine(title);
  return oneLine(`${cveId} affects ${displayName}.`);
}

function referencesOf(cna: Container | undefined): string[] {
  const out: string[] = [];
  for (const r of arr(cna?.references)) {
    const url = str((r as { url?: unknown } | null)?.url);
    if (url !== undefined && /^https?:\/\//.test(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

export function cveRecordUrl(cveId: string): string {
  return `https://www.cve.org/CVERecord?id=${cveId}`;
}

export function cvelistSourceId(cveId: string, productId: string): string {
  return `${cveId}|${productId}`;
}

// `comparatorFor` maps a catalog comparator name to its comparator
// (NAMED_COMPARATORS). An unknown name keeps every bound raw.
export function normalizeCveRecord(
  input: unknown,
  resolved: ReadonlyMap<string, ResolvedProduct>,
  comparatorFor: (name: string) => Comparator | undefined,
): NormalizedRecord {
  const record = input as CveRecord;
  const meta = record?.cveMetadata;
  const cveId = str(meta?.cveId);
  if (cveId === undefined || !/^CVE-\d{4}-\d{4,}$/.test(cveId)) throw new CvelistFormatError("record has no cveMetadata.cveId");
  if (meta?.state === "REJECTED") return { cveId, rejected: true, docs: [], warnings: [] };

  const published = isoUtc(str(meta?.datePublished) ?? str(meta?.dateReserved) ?? "");
  const modified = isoUtc(str(meta?.dateUpdated) ?? str(meta?.datePublished) ?? "");
  if (published === undefined || modified === undefined) throw new CvelistFormatError(`${cveId}: record has no publish or update date`);

  // product_id -> merged entries of that product.
  const byProduct = new Map<string, { hit: ResolvedProduct; product: ProductRef; ranges: AffectedRange[]; fixed: string[] }>();
  for (const e of entries(record)) {
    if (!isAffectedEntry(e)) continue;
    const r = resolveEntry(e, resolved);
    if (!r) continue;
    let acc = byProduct.get(r.hit.product_id);
    if (!acc) {
      const product: ProductRef = { vendor: str(e.vendor) ?? "", product: str(e.product) ?? "" };
      if (r.cpe !== undefined) product.cpe = r.cpe;
      acc = { hit: r.hit, product, ranges: [], fixed: [] };
      byProduct.set(r.hit.product_id, acc);
    }
    const versions = arr(e.versions).map((v) => (v ?? {}) as CveVersion);
    if (versions.length === 0) acc.ranges.push({ introduced: "0" });
    else if (!versions.some((v) => v.status === "affected")) {
      const { ranges, fixed } = rangesOfUnaffected(versions, comparatorFor(r.hit.comparator));
      acc.ranges.push(...ranges);
      acc.fixed.push(...fixed);
    }
    for (const v of versions) {
      if (v.status !== "affected") continue;
      const { ranges, fixed } = rangesOfVersion(v);
      acc.ranges.push(...ranges);
      acc.fixed.push(...fixed);
    }
  }

  const cna = record.containers?.cna;
  const severity = severityOf(record);
  const references = referencesOf(cna);
  const docs: ProductDoc[] = [];
  const warnings: string[] = [];
  for (const [productId, acc] of [...byProduct].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const cmp = comparatorFor(acc.hit.comparator);
    const freeText = acc.ranges.some((r) => !boundsValid(r, cmp));
    if (freeText) warnings.push(`${cveId} ${productId}: affected versions are not machine-readable, stored raw`);
    const fixed = [...new Set(acc.fixed)].filter((f) => cmp !== undefined && cmp.valid(f));
    const action = freeText ? FREE_TEXT_ACTION : cmp ? osvAction(acc.hit.display_name, fixed, cmp.compare) : NO_FIX;
    const sourceId = cvelistSourceId(cveId, productId);
    const url = cveRecordUrl(cveId);
    const doc: AdvisoryInput = {
      cve_ids: [cveId],
      ecosystem: "product",
      component: productId,
      affected: acc.ranges,
      fixed_versions: fixed,
      severity,
      exploited: false,
      published_at: published,
      modified_at: modified,
      summary: summaryOf(cna, cveId, acc.hit.display_name),
      action,
      references,
      sources: [{ source: CVELIST_SOURCE, source_id: sourceId, url }],
    };
    docs.push({ doc, key: { source: CVELIST_SOURCE, source_id: sourceId }, product: acc.product });
  }
  return { cveId, rejected: false, docs, warnings };
}
