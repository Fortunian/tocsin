// TCS-116: OSV withdraws a record by setting `withdrawn` on it. A withdrawn
// record matches no version, so its doc is stored with empty ranges, and only
// over a row we already hold: a withdrawn record never creates a row.
// The refetch pass re-reads a fixed list of OSV ids once (sources.config_json
// `refetch_ids` of row osv), for a record whose cursor time is already past.
import { getVuln, OsvHttpError } from "./osv-client";
import type { AdvisoryInput, IngestContext, RunResult } from "./types";

export const REFETCH_DONE_KEY = "osv:refetch-done";

// The OSV source ids of a list that advisory_sources holds. ?1 a JSON array of
// source ids. Drives from json_each and seeks advisory_sources by its primary
// key (source, source_id), the same shape as BARE_KEY_SQL.
export const STORED_OSV_KEYS_SQL =
  "SELECT s.source_id FROM json_each(?1) j CROSS JOIN advisory_sources s ON s.source = 'osv' AND s.source_id = j.value";

// The doc of a withdrawn record: no affected range and no fix, so no version
// matches it. Every other field stays as the source gave it.
export function withdrawnDoc(doc: AdvisoryInput, withdrawnAt: string): AdvisoryInput {
  return {
    ...doc,
    affected: [],
    fixed_versions: [],
    summary: `Withdrawn: ${doc.summary}`.replace(/\s+/g, " ").trim().slice(0, 200).trim(),
    action: `Withdrawn by OSV on ${withdrawnAt.slice(0, 10)}. No action needed.`,
  };
}

export async function storedOsvKeys(db: D1Database, sourceIds: string[]): Promise<Set<string>> {
  if (sourceIds.length === 0) return new Set();
  const { results } = await db.prepare(STORED_OSV_KEYS_SQL).bind(JSON.stringify(sourceIds)).all<{ source_id: string }>();
  return new Set(results.map((r) => r.source_id));
}

export interface RefetchConfig {
  refetch_ids: string[];
  page_size: number;
  api_base: string;
}

// The canonical marker value: the sorted id list as JSON.
export function refetchMarker(ids: string[]): string {
  return JSON.stringify([...ids].sort());
}

// Re-reads each id of `refetch_ids` once, through the same write path as a CSV
// page (`write`). The marker is written only after every id completed; a thrown
// HTTP or D1 error leaves it unset, so the next tick tries again. A 404 is a
// permanent data problem: an error line, and the id counts as complete.
// The pass never reads or writes the OSV cursor.
export async function refetchPass(
  ctx: IngestContext,
  cfg: RefetchConfig,
  result: RunResult,
  write: (fetched: { rowId: string; vuln: unknown }[]) => Promise<void>,
): Promise<void> {
  if (cfg.refetch_ids.length === 0) return;
  const marker = refetchMarker(cfg.refetch_ids);
  if ((await ctx.env.CURSORS.get(REFETCH_DONE_KEY)) === marker) return;
  const fetched: { rowId: string; vuln: unknown }[] = [];
  for (const id of cfg.refetch_ids.slice(0, cfg.page_size)) {
    try {
      fetched.push({ rowId: id, vuln: await getVuln(ctx.fetch, cfg.api_base, id) });
      result.fetched += 1;
    } catch (err) {
      if (!(err instanceof OsvHttpError) || err.status !== 404) throw err;
      result.errors.push(`refetch ${id}: not found on OSV (HTTP 404)`);
    }
  }
  await write(fetched);
  if (cfg.refetch_ids.length > cfg.page_size) {
    result.errors.push(
      `refetch_ids: ${cfg.refetch_ids.length} ids, more than page_size ${cfg.page_size}; the rest were not read`,
    );
    return;
  }
  await ctx.env.CURSORS.put(REFETCH_DONE_KEY, marker);
}
