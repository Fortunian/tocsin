// Retry of one D1 call on a D1 overload error (TCS-110). D1 answers
// "D1 DB is overloaded. Too many resources consumed within a 10 second window."
// when the statements of the last 10 seconds used too much. A wait longer than
// that window lets the same call pass. Any other error is not retried: a
// broken statement must fail at once.
import { posIntConfig } from "./config";

const OVERLOAD = "D1 DB is overloaded";

export function isD1Overload(err: unknown): boolean {
  return err instanceof Error && err.message.includes(OVERLOAD);
}

export interface D1RetryOptions {
  // Calls in total, the first one included.
  attempts: number;
  // Wait before retry n (n = 1, 2, ...) is baseMs * 2^(n-1).
  baseMs: number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withD1Retry<T>(fn: () => Promise<T>, opts: D1RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? realSleep;
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (err) {
      if (!isD1Overload(err) || n >= opts.attempts) throw err;
      await sleep(opts.baseMs * 2 ** (n - 1));
    }
  }
}

// Code fallbacks for the knobs d1_retry_attempts and d1_retry_base_ms of a
// sources.config_json row (repo iron rule 5). 5 calls wait 1+2+4+8 = 15 s in
// total, more than the 10 s D1 window.
export const D1_RETRY_DEFAULTS = { attempts: 5, baseMs: 1000 } as const;

export function d1RetryConfig(raw: Record<string, unknown>, source: string): { attempts: number; baseMs: number } {
  return {
    attempts: posIntConfig(raw, source, "d1_retry_attempts", D1_RETRY_DEFAULTS.attempts),
    baseMs: posIntConfig(raw, source, "d1_retry_base_ms", D1_RETRY_DEFAULTS.baseMs),
  };
}
