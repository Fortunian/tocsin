// Test helper (TCS-110): a D1 wrapper that records every statement it sends
// and throws a chosen error on chosen calls. It passes everything else to the
// real binding, so the rows written are real rows.

export const D1_OVERLOAD_MESSAGE = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

export interface D1Call {
  // "all" | "first" | "run" | "raw" for one statement, "batch" for db.batch().
  kind: string;
  // The SQL of each statement (one for a single call, N for a batch).
  sql: string[];
  // 1-based count of calls of this kind so far, including this one.
  n: number;
}

export interface FlakyD1 {
  db: D1Database;
  calls: D1Call[];
}

// fail: return an Error to throw it instead of sending the call. The call is
// still recorded, so a test can count attempts.
export function flakyD1(real: D1Database, fail: (call: D1Call) => Error | null = () => null): FlakyD1 {
  const calls: D1Call[] = [];
  const counts = new Map<string, number>();
  const sqlOf = new WeakMap<object, string>();
  const realOf = new WeakMap<object, D1PreparedStatement>();

  function record(kind: string, sql: string[]): void {
    const n = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, n);
    const call = { kind, sql, n };
    calls.push(call);
    const err = fail(call);
    if (err) throw err;
  }

  function wrap(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
    const w = {
      bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql),
      first: async (col?: string) => {
        record("first", [sql]);
        return col === undefined ? stmt.first() : stmt.first(col);
      },
      all: async () => {
        record("all", [sql]);
        return stmt.all();
      },
      run: async () => {
        record("run", [sql]);
        return stmt.run();
      },
      raw: async (opts?: { columnNames?: boolean }) => {
        record("raw", [sql]);
        return opts?.columnNames ? stmt.raw({ columnNames: true }) : stmt.raw();
      },
    } as unknown as D1PreparedStatement;
    sqlOf.set(w, sql);
    realOf.set(w, stmt);
    return w;
  }

  const db = {
    prepare: (sql: string) => wrap(real.prepare(sql), sql),
    batch: async (stmts: D1PreparedStatement[]) => {
      record("batch", stmts.map((s) => sqlOf.get(s) ?? "?"));
      return real.batch(stmts.map((s) => realOf.get(s) ?? s));
    },
    exec: (q: string) => real.exec(q),
    dump: () => real.dump(),
    withSession: (c?: string) => real.withSession(c),
  } as unknown as D1Database;
  return { db, calls };
}

export function overload(): Error {
  return new Error(D1_OVERLOAD_MESSAGE);
}
