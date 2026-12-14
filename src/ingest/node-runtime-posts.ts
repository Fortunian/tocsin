// The node-runtime post ledger: table node_runtime_posts (migrations/0020).
// One row per post URL. ok and empty are terminal (the newest feed post in
// state ok or empty is read again, because Node edits a post in place);
// pending waits for next_check_at; failed retries until next_check_at is
// NULL, and is then terminal. A recent post that is incomplete or has no CVE
// heading is empty after max_attempts reads. A pending pre-announcement has no
// read cap: older than pre_announcement_max_days it is failed with no next check.

export type PostState = "ok" | "empty" | "pending" | "failed";

export interface PostRow {
  url: string;
  published: string;
  state: PostState;
  attempts: number;
  parser_rev: string;
  next_check_at: string | null;
  // NULL on a row written before the column was filled (a seeded test row).
  title: string | null;
}

const COLS = "url, published, state, attempts, parser_rev, next_check_at, title";
const MAX_ERROR_CHARS = 500;

export const POST_SQL = {
  // Primary-key seeks for every listed URL, one JSON parameter (D1 allows 100 bound parameters).
  known: `SELECT ${COLS} FROM node_runtime_posts WHERE url IN (SELECT value FROM json_each(?))`,
  // idx_node_runtime_posts_state_next.
  due: `SELECT ${COLS} FROM node_runtime_posts WHERE state = ? AND next_check_at <= ? ORDER BY next_check_at LIMIT ?`,
  // idx_node_runtime_posts_state_next (state IN): a recent post (published >= ?)
  // the parser did not read in full holds coverage_since back: a failed row, an
  // empty row with a note (an attempt cap), or an ok row with CVE headings not
  // emitted. An empty row with no note (no CVE headings in an old post) does not.
  unread:
    "SELECT 1 AS r FROM node_runtime_posts WHERE state IN ('failed', 'empty', 'ok') AND published >= ? " +
    "AND (state = 'failed' OR (state = 'empty' AND last_error IS NOT NULL) OR (state = 'ok' AND unemitted > 0)) LIMIT 1",
  // Node release state for coverage (TCS-113), one row. Bind 1 = now (ISO),
  // binds 2 and 3 = code fallbacks of pre_announcement_max_days and
  // abandoned_hold_days (read from sources.config_json of row node-runtime by
  // primary key, once per statement). Columns:
  // - pending: JSON {url, published} of the newest pending pre-announcement
  //   younger than max_days (a release that is coming, not a gap), or NULL.
  // - held: 1 when a pre-announcement holds node coverage back, else NULL: a
  //   pending row older than max_days (not read again yet), or an abandoned row
  //   (the ": pre-announcement with no release after " marker of the failed
  //   note, after N days, and of the legacy empty note, after N reads),
  //   published within max_days + hold_days of now (TCS-109).
  // Both subselects use idx_node_runtime_posts_state_next (state = / state IN).
  nodeRelease:
    "WITH cfg AS (SELECT " +
    "COALESCE((SELECT CAST(json_extract(config_json, '$.pre_announcement_max_days') AS INTEGER) FROM sources WHERE id = 'node-runtime'), ?2) AS max_days, " +
    "COALESCE((SELECT CAST(json_extract(config_json, '$.abandoned_hold_days') AS INTEGER) FROM sources WHERE id = 'node-runtime'), ?3) AS hold_days), " +
    "b AS (SELECT strftime('%Y-%m-%dT%H:%M:%SZ', ?1, '-' || max_days || ' days') AS young, " +
    "strftime('%Y-%m-%dT%H:%M:%SZ', ?1, '-' || (max_days + hold_days) || ' days') AS oldest FROM cfg) " +
    "SELECT " +
    "(SELECT json_object('url', p.url, 'published', p.published) FROM node_runtime_posts p, b " +
    "WHERE p.state = 'pending' AND p.published >= b.young ORDER BY p.published DESC LIMIT 1) AS pending, " +
    "(SELECT 1 FROM node_runtime_posts p, b WHERE p.state IN ('pending', 'failed', 'empty') AND p.published >= b.oldest " +
    "AND ((p.state = 'pending' AND p.published < b.young) OR (p.state <> 'pending' AND p.last_error LIKE '%: pre-announcement with no release after %')) LIMIT 1) AS held",
  write:
    "INSERT INTO node_runtime_posts (url, published, state, attempts, last_error, parser_rev, next_check_at, updated_at, title, unemitted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(url) DO UPDATE SET published = excluded.published, state = excluded.state, attempts = excluded.attempts, last_error = excluded.last_error, " +
    "parser_rev = excluded.parser_rev, next_check_at = excluded.next_check_at, updated_at = excluded.updated_at, title = COALESCE(excluded.title, title), unemitted = excluded.unemitted",
} as const;

export interface PostWrite {
  url: string;
  published: string;
  state: PostState;
  attempts: number;
  parser_rev: string;
  // Empty or absent keeps the stored title.
  title?: string;
  // CVE headings of the read that gave no advisory. Absent is 0: every read sets it.
  unemitted?: number;
  last_error?: string;
  next_check_at?: string;
}

export interface Ledger {
  known: Map<string, PostRow>;
  due: PostRow[];
}

// The known rows of the given URLs and the due pending and failed rows
// (at most `limit` of each), in one batch: 1 round trip, 3 statements.
export async function readLedger(db: D1Database, urls: string[], now: Date, limit: number): Promise<Ledger> {
  const at = now.toISOString();
  const [known, pending, failed] = await db.batch<PostRow>([
    db.prepare(POST_SQL.known).bind(JSON.stringify(urls)),
    db.prepare(POST_SQL.due).bind("pending", at, limit),
    db.prepare(POST_SQL.due).bind("failed", at, limit),
  ]);
  return { known: new Map(known.results.map((r) => [r.url, r])), due: [...pending.results, ...failed.results] };
}

// True when a post published at or after `sinceIso` holds coverage_since back (POST_SQL.unread).
export async function hasUnreadRecent(db: D1Database, sinceIso: string): Promise<boolean> {
  return (await db.prepare(POST_SQL.unread).bind(sinceIso).first<{ r: number }>()) !== null;
}

export async function writePost(db: D1Database, w: PostWrite, now: Date): Promise<void> {
  await db
    .prepare(POST_SQL.write)
    .bind(
      w.url,
      w.published,
      w.state,
      w.attempts,
      w.last_error === undefined ? null : w.last_error.slice(0, MAX_ERROR_CHARS),
      w.parser_rev,
      w.next_check_at ?? null,
      now.toISOString(),
      w.title === undefined || w.title === "" ? null : w.title,
      w.unemitted ?? 0,
    )
    .run();
}
