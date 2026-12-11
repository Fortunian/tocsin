// Retry of one D1 call on a D1 overload error, with exponential backoff.
// D1 answers "D1 DB is overloaded" when a 10-second resource window is full;
// waiting longer than that window frees it. Any other error is thrown at once.
// A db.batch() is one transaction in D1, so a retried batch never half-applies.

// Code fallbacks for the sources.config_json keys retry_attempts and
// retry_base_ms of each source row (repo iron rule 5). The waits 2 s, 4 s and
// 8 s add up to 14 s, longer than D1's 10-second window.
export const D1_RETRY_DEFAULTS = { attempts: 4, baseMs: 2000 } as const;

import { posIntConfig } from "./config";

export interface D1RetryOptions {
  // Calls in total, the first one included.
  attempts: number;
  // The first wait. Wait n is baseMs * 2^(n-1).
  baseMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export function isD1Overload(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /D1 DB is overloaded/.test(err.message) || /Too many resources consumed/.test(err.message);
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withD1Retry<T>(fn: () => Promise<T>, opts: D1RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? realSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= opts.attempts || !isD1Overload(err)) throw err;
      await sleep(opts.baseMs * 2 ** (attempt - 1));
    }
  }
}

// The retry knobs of one source row's parsed config_json. A bad value throws,
// as every other config key does.
export function d1RetryConfig(raw: Record<string, unknown>, source: string): D1RetryOptions {
  return {
    attempts: posIntConfig(raw, source, "retry_attempts", D1_RETRY_DEFAULTS.attempts),
    baseMs: posIntConfig(raw, source, "retry_base_ms", D1_RETRY_DEFAULTS.baseMs),
  };
}
