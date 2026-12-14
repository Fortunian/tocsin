// Maps sources.id to its ingester. runIngesters runs every enabled source
// that has one, in sequence; one failure never stops the others.
import type { Env } from "../env";
import { bunRuntime } from "./bun-runtime";
import { D1_RETRY_DEFAULTS, d1RetryConfig, withD1Retry } from "./d1-retry";
import { denoRuntime } from "./deno-runtime";
import { epss } from "./epss";
import { kev } from "./kev";
import { nodeEol } from "./node-eol";
import { nodeRuntime } from "./node-runtime";
import { nvd } from "./nvd";
import { osv } from "./osv";
import { phpRuntime } from "./php-runtime";
import { pythonRuntime } from "./python-runtime";
import type { Ingester, RunResult } from "./types";

export const defaultRegistry: Record<string, Ingester> = {
  osv,
  nvd,
  kev,
  epss,
  "node-runtime": nodeRuntime,
  "node-eol": nodeEol,
  "php-runtime": phpRuntime,
  "python-runtime": pythonRuntime,
  "deno-runtime": denoRuntime,
  "bun-runtime": bunRuntime,
};

// sources is a fixed set of rows (docs/RETENTION.md); this scan is bounded.
export const ENABLED_SOURCES_SQL = "SELECT id, kind, config_json, coverage_since FROM sources WHERE enabled = 1 ORDER BY id";
// last_warning holds only the warnings of this run: a run with none (or a
// thrown run, whose warnings are not known) writes NULL (TCS-113).
const MARK_OK = "UPDATE sources SET last_run_at = ?, last_ok_at = ?, last_error = NULL, last_warning = ? WHERE id = ?";
const MARK_FAILED = "UPDATE sources SET last_run_at = ?, last_error = ?, last_warning = ? WHERE id = ?";
const MAX_ERROR_CHARS = 1000;

export type SourceOutcome =
  | { source: string; status: "ok"; result: RunResult }
  | { source: string; status: "failed"; error: string; result?: RunResult }
  | { source: string; status: "skipped"; reason: string };

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function warningText(result: RunResult | undefined): string | null {
  const w = result?.warnings;
  return w && w.length > 0 ? w.join("; ").slice(0, MAX_ERROR_CHARS) : null;
}

function parseConfig(json: string): Record<string, unknown> {
  const v: unknown = JSON.parse(json);
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("config_json is not a JSON object");
  return v as Record<string, unknown>;
}

// The retry knobs of the row (d1_retry_attempts, d1_retry_base_ms). A config
// that does not parse or holds a bad value uses the code fallbacks, so the
// status write is still retried.
function statusRetry(json: string, source: string): { attempts: number; baseMs: number } {
  try {
    return d1RetryConfig(parseConfig(json), source);
  } catch {
    return { ...D1_RETRY_DEFAULTS };
  }
}

export async function runIngesters(env: Env, registry: Record<string, Ingester>, now: () => Date): Promise<SourceOutcome[]> {
  const { results: rows } = await env.DB.prepare(ENABLED_SOURCES_SQL).all<{ id: string; kind: string; config_json: string; coverage_since: string | null }>();
  const outcomes: SourceOutcome[] = [];

  for (const row of rows) {
    const ingester = Object.hasOwn(registry, row.id) ? registry[row.id] : undefined;
    let outcome: SourceOutcome;
    if (!ingester) {
      outcome = { source: row.id, status: "skipped", reason: "no ingester registered" };
      console.log(JSON.stringify({ lane: "ingest", ...outcome }));
      outcomes.push(outcome);
      continue;
    }
    try {
      const config = parseConfig(row.config_json);
      const result = await ingester.run({
        env,
        source: { id: row.id, kind: row.kind, config, coverage_since: row.coverage_since },
        now,
        fetch: (input, init) => fetch(input, init),
      });
      outcome =
        result.errors.length === 0
          ? { source: row.id, status: "ok", result }
          : { source: row.id, status: "failed", error: `${result.summary ? `${result.summary} | ` : ""}${result.errors.length} record error(s): ${result.errors.join("; ")}`, result };
    } catch (err) {
      outcome = { source: row.id, status: "failed", error: errorText(err) };
    }

    try {
      const at = now().toISOString();
      // TCS-110: the write runs right after the source's own statements and can
      // meet a D1 overload. Before this retry, kev's last_run_at stayed at
      // 2026-12-08 for 3 days while kev ran on every tick.
      const retry = statusRetry(row.config_json, row.id);
      if (outcome.status === "ok") {
        const result = outcome.result;
        await withD1Retry(() => env.DB.prepare(MARK_OK).bind(at, at, warningText(result), row.id).run(), retry);
      } else if (outcome.status === "failed") {
        const { error, result } = outcome;
        await withD1Retry(() => env.DB.prepare(MARK_FAILED).bind(at, error.slice(0, MAX_ERROR_CHARS), warningText(result), row.id).run(), retry);
      }
    } catch (err) {
      // The status write failing for one source must not stop the next one.
      console.log(JSON.stringify({ lane: "ingest", source: row.id, status: "status_write_failed", error: errorText(err) }));
    }
    console.log(JSON.stringify({ lane: "ingest", ...outcome }));
    outcomes.push(outcome);
  }
  return outcomes;
}
