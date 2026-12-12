// A D1 and KV wrapper for TCS-110 tests: counts the KEV match statements,
// the batch() calls and the KV puts, and throws the production D1 overload
// error on demand. Every call is forwarded to the real binding.
import type { Env } from "../../src/env";

export const OVERLOAD_MESSAGE = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

export interface Spy {
  env: Env;
  // The bind arguments of each KEV match statement (one entry per statement).
  matchBinds: unknown[][];
  // The statement count of each batch() call, failed attempts included.
  batchSizes: number[];
  // The next N batch() calls throw the overload error.
  failBatches: number;
  failAllBatches: boolean;
  // The next N "UPDATE sources SET last_run_at" writes throw the overload error.
  failMarks: number;
  markCalls: number;
  puts: Record<string, number>;
}

const MATCH_PREFIX = "SELECT id, cve_primary, doc_json FROM advisories WHERE cve_primary IN";
const MARK_PREFIX = "UPDATE sources SET last_run_at";

function forward<T extends object>(target: T, prop: PropertyKey): unknown {
  const v = Reflect.get(target, prop);
  return typeof v === "function" ? v.bind(target) : v;
}

export function spyEnv(real: Env): Spy {
  const spy: Spy = { env: real, matchBinds: [], batchSizes: [], failBatches: 0, failAllBatches: false, failMarks: 0, markCalls: 0, puts: {} };
  const db = new Proxy(real.DB, {
    get(t, p) {
      if (p === "prepare") {
        return (sql: string) => {
          const stmt = t.prepare(sql);
          if (sql.startsWith(MATCH_PREFIX)) {
            return new Proxy(stmt, {
              get(s, q) {
                if (q === "bind") return (...args: unknown[]) => {
                  spy.matchBinds.push(args);
                  return s.bind(...args);
                };
                return forward(s, q);
              },
            });
          }
          if (sql.startsWith(MARK_PREFIX)) {
            return new Proxy(stmt, {
              get(s, q) {
                if (q === "bind") return (...args: unknown[]) => {
                  const bound = s.bind(...args);
                  return {
                    run: async () => {
                      spy.markCalls += 1;
                      if (spy.failMarks > 0) {
                        spy.failMarks -= 1;
                        throw new Error(OVERLOAD_MESSAGE);
                      }
                      return bound.run();
                    },
                  };
                };
                return forward(s, q);
              },
            });
          }
          return stmt;
        };
      }
      if (p === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          spy.batchSizes.push(stmts.length);
          if (spy.failAllBatches || spy.failBatches > 0) {
            spy.failBatches = Math.max(0, spy.failBatches - 1);
            throw new Error(OVERLOAD_MESSAGE);
          }
          return t.batch(stmts);
        };
      }
      return forward(t, p);
    },
  });
  const kv = new Proxy(real.CURSORS, {
    get(t, p) {
      if (p === "put") {
        return (key: string, ...rest: unknown[]) => {
          spy.puts[key] = (spy.puts[key] ?? 0) + 1;
          return (t.put as (...a: unknown[]) => Promise<void>)(key, ...rest);
        };
      }
      return forward(t, p);
    },
  });
  spy.env = { ...real, DB: db, CURSORS: kv };
  return spy;
}

export function reset(spy: Spy): void {
  spy.matchBinds = [];
  spy.batchSizes = [];
  spy.failBatches = 0;
  spy.failAllBatches = false;
  spy.failMarks = 0;
  spy.markCalls = 0;
  spy.puts = {};
}
