// The CISA KEV ingester: downloads the Known Exploited Vulnerabilities JSON
// feed once per run and sets exploited=true on every advisory whose primary
// CVE is listed. A newly exploited advisory gets a new cursor, so feed
// subscribers see it again, and exploited_at = the run time, so webhook
// enqueue sends it even when the CVE is old (src/queue/enqueue.ts). exploited is never set back to false.
// This file is the KEV seam: the only code that reads the KEV feed.
//
// The run diffs the feed against the catalog it stored last time (KV key
// kev:state), so a normal run reads and writes only for new CVEs, not for the
// whole catalog. A late scan over the cursor index catches an advisory that
// arrived after its CVE was already in the catalog. Every D1 call is retried
// on a D1 overload (src/ingest/d1-retry.ts), and writes go in db.batch()
// chunks of write_chunk statements.
import { appendSource, canonicalJson, checked, UPSERT_SQL } from "./upsert";
import { posIntConfig, urlConfig } from "./config";
import { d1RetryConfig, withD1Retry } from "./d1-retry";
import type { IngestContext, Ingester, RunResult } from "./types";
import type { Advisory } from "../schema/advisory";

// Code fallbacks for sources.config_json of row "kev" (repo iron rule 5).
// retry_attempts and retry_base_ms fall back to D1_RETRY_DEFAULTS (src/ingest/d1-retry.ts).
const DEFAULTS = {
  feed_url: "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
  // Advisory updates per run, new CVEs and late advisories together.
  max_updates_per_run: 500,
  // Statements per db.batch().
  write_chunk: 25,
  // Rows per late scan (id, cve_primary, cursor only).
  late_scan_rows: 2000,
};

const CVE = /^CVE-\d{4}-\d{4,}$/;
// D1 allows 100 bound parameters per statement.
const CHUNK = 90;

// The catalog as the last finished run saw it. Every value is safe to lose:
// an empty snapshot makes every CVE new again, and the UPDATE is a no-op on a
// flagged row.
export const KEV_STATE_KEY = "kev:state";
interface KevState {
  v: 1;
  // The late scan reads advisories with cursor > advisory_after.
  advisory_after: number;
  // CVE id -> fingerprint of its feed entries. A CVE is here only when every
  // matching advisory is flagged.
  entries: Record<string, string>;
}

const inList = (n: number) => Array(n).fill("?").join(", ");

export const KEV_SQL = {
  // idx_advisories_cve_primary. `exploited = 0` is the watermark: a flagged row is never read again.
  match: (n: number) => `SELECT id, cve_primary FROM advisories WHERE cve_primary IN (${inList(n)}) AND exploited = 0 ORDER BY cve_primary, id`,
  // idx_advisories_exploited_cursor (exploited, cursor), bounded by late_scan_rows.
  late: "SELECT id, cve_primary, cursor FROM advisories WHERE exploited = 0 AND cursor > ? ORDER BY cursor LIMIT ?",
  // Primary key.
  docs: (n: number) => `SELECT id, doc_json FROM advisories WHERE id IN (${inList(n)}) AND exploited = 0`,
  // idx_advisories_cursor. Read once, when there is no stored snapshot.
  maxCursor: "SELECT COALESCE(MAX(cursor), 0) AS c FROM advisories",
  update: `UPDATE advisories SET exploited = 1, exploited_at = ?, doc_json = ?, cursor = ${UPSERT_SQL.nextCursor} WHERE id = ? AND exploited = 0`,
} as const;

export class KevHttpError extends Error {
  constructor(readonly status: number) {
    super(`KEV feed HTTP ${status}`);
    this.name = "KevHttpError";
  }
}

export class KevFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KevFormatError";
  }
}

// The feed entries per well-formed CVE id. A body that is not the KEV feed
// shape throws: a broken download must never read as "nothing is exploited".
function kevGroups(body: unknown): Map<string, unknown[]> {
  const list = (body as { vulnerabilities?: unknown } | null)?.vulnerabilities;
  if (!Array.isArray(list)) throw new KevFormatError("KEV feed has no vulnerabilities list");
  const groups = new Map<string, unknown[]>();
  for (const v of list) {
    const id = (v as { cveID?: unknown } | null)?.cveID;
    if (typeof id !== "string" || !CVE.test(id)) continue;
    const g = groups.get(id);
    if (g) g.push(v);
    else groups.set(id, [v]);
  }
  return groups;
}

// The CVE ids the feed lists, sorted.
export function kevCves(body: unknown): string[] {
  return [...kevGroups(body).keys()].sort();
}

// CVE id -> the first 16 hex chars of SHA-256 over the canonical JSON of its entries.
export async function kevEntries(body: unknown): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const enc = new TextEncoder();
  for (const [cve, list] of kevGroups(body)) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(canonicalJson(list))));
    out.set(cve, [...digest.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(""));
  }
  return out;
}

function parseState(raw: string | null): KevState | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<KevState> | null;
    if (!v || v.v !== 1 || typeof v.advisory_after !== "number" || !v.entries || typeof v.entries !== "object" || Array.isArray(v.entries)) return null;
    return v as KevState;
  } catch {
    return null;
  }
}

interface Target {
  id: string;
  cve: string;
  // Set for a late-scan hit; the late watermark stops before the first one not written.
  cursor?: number;
}

async function run(ctx: IngestContext): Promise<RunResult> {
  const raw = ctx.source.config;
  const feedUrl = urlConfig(raw, "kev", "feed_url", DEFAULTS.feed_url);
  const maxUpdates = posIntConfig(raw, "kev", "max_updates_per_run", DEFAULTS.max_updates_per_run);
  const writeChunk = posIntConfig(raw, "kev", "write_chunk", DEFAULTS.write_chunk);
  const lateRows = posIntConfig(raw, "kev", "late_scan_rows", DEFAULTS.late_scan_rows);
  const retry = { ...d1RetryConfig(raw, "kev"), sleep: ctx.sleep };
  const d1 = <T>(fn: () => Promise<T>) => withD1Retry(fn, retry);
  const db = ctx.env.DB;
  const kv = ctx.env.CURSORS;
  const nowIso = ctx.now().toISOString();

  const res = await ctx.fetch(feedUrl);
  if (!res.ok) throw new KevHttpError(res.status);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new KevFormatError("KEV feed is not JSON");
  }
  const entries = await kevEntries(body);

  // Diff against the stored catalog. No snapshot: every CVE is new, and the
  // late scan starts at today's last cursor (step A covers everything older).
  const prev = parseState(await kv.get(KEV_STATE_KEY));
  const after = prev
    ? prev.advisory_after
    : ((await d1(() => db.prepare(KEV_SQL.maxCursor).first<{ c: number }>()))?.c ?? 0);
  const prevEntries = prev?.entries ?? {};
  const added: string[] = [];
  let changed = 0;
  for (const [cve, fp] of entries) {
    const old = Object.hasOwn(prevEntries, cve) ? prevEntries[cve] : undefined;
    if (old === undefined) added.push(cve);
    else if (old !== fp) changed += 1;
  }
  added.sort();
  let removed = 0;
  for (const cve of Object.keys(prevEntries)) if (!entries.has(cve)) removed += 1;

  // Step A: the unflagged advisories of each new CVE.
  const targets: Target[] = [];
  for (let i = 0; i < added.length; i += CHUNK) {
    const chunk = added.slice(i, i + CHUNK);
    const { results } = await d1(() => db.prepare(KEV_SQL.match(chunk.length)).bind(...chunk).all<{ id: string; cve_primary: string }>());
    for (const r of results) targets.push({ id: r.id, cve: r.cve_primary });
  }

  // Step B: advisories stored or changed after the last run, for CVEs that
  // were already in the catalog.
  const { results: page } = await d1(() => db.prepare(KEV_SQL.late).bind(after, lateRows).all<{ id: string; cve_primary: string | null; cursor: number }>());
  let late = 0;
  for (const r of page) {
    if (r.cve_primary !== null && entries.has(r.cve_primary) && Object.hasOwn(prevEntries, r.cve_primary)) {
      targets.push({ id: r.id, cve: r.cve_primary, cursor: r.cursor });
      late += 1;
    }
  }

  const result: RunResult = { fetched: 1, upserted: 0, unchanged: 0, errors: [], deferred: 0 };
  const unfinished = new Set<string>();
  let firstDeferredLate: number | null = null;
  const work = targets.slice(0, maxUpdates);
  for (const t of targets.slice(maxUpdates)) {
    // Still exploited = 0, so a later run picks it up.
    result.deferred! += 1;
    unfinished.add(t.cve);
    if (t.cursor !== undefined && (firstDeferredLate === null || t.cursor < firstDeferredLate)) firstDeferredLate = t.cursor;
  }

  for (let i = 0; i < work.length; i += writeChunk) {
    const chunk = work.slice(i, i + writeChunk);
    const docs = new Map<string, string>();
    for (let j = 0; j < chunk.length; j += CHUNK) {
      const ids = chunk.slice(j, j + CHUNK).map((t) => t.id);
      const { results } = await d1(() => db.prepare(KEV_SQL.docs(ids.length)).bind(...ids).all<{ id: string; doc_json: string }>());
      for (const r of results) docs.set(r.id, r.doc_json);
    }
    const writes: D1PreparedStatement[] = [];
    for (const t of chunk) {
      const json = docs.get(t.id);
      // Gone or flagged since the scan: nothing to write.
      if (json === undefined) continue;
      const doc = JSON.parse(json) as Advisory;
      let next: Advisory;
      try {
        next = checked({
          ...doc,
          exploited: true,
          sources: appendSource(doc.sources, { source: "kev", source_id: t.cve, url: feedUrl }),
        });
      } catch (err) {
        result.errors.push(`${t.cve}: ${err instanceof Error ? err.message : String(err)}`);
        // A new CVE stays out of the snapshot, so the next run tries it again.
        unfinished.add(t.cve);
        continue;
      }
      writes.push(db.prepare(KEV_SQL.update).bind(nowIso, canonicalJson(next), t.id));
    }
    if (writes.length > 0) {
      for (const w of await d1(() => db.batch(writes))) result.upserted += w.meta.changes ?? 0;
    }
  }

  // Written only after every D1 write. A CVE enters the snapshot only when all
  // its advisories are flagged; a known CVE keeps its place (the late scan
  // watermark holds its deferred advisories).
  const nextEntries: Record<string, string> = {};
  for (const [cve, fp] of entries) {
    if (Object.hasOwn(prevEntries, cve) || !unfinished.has(cve)) nextEntries[cve] = fp;
  }
  const lastCursor = page.length > 0 ? page[page.length - 1].cursor : after;
  const advisoryAfter = firstDeferredLate !== null ? firstDeferredLate - 1 : lastCursor;
  const state: KevState = { v: 1, advisory_after: advisoryAfter, entries: nextEntries };
  await kv.put(KEV_STATE_KEY, JSON.stringify(state));

  // The registry's run log line carries deferred and incomplete.
  result.incomplete = result.deferred! > 0;
  result.summary = `kev: added=${added.length} changed=${changed} removed=${removed} late=${late} written=${result.upserted} deferred=${result.deferred}`;
  return result;
}

export const kev: Ingester = { id: "kev", run };
