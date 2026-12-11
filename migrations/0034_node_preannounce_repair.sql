-- TCS-109: a Node pre-announcement is never terminal by a read count. The old
-- parser read the November and December 2026 posts (CVE headings in <h3>) as
-- pre-announcements, and the old 10-read cap made them terminal. This one-time
-- repair puts those two posts and every failed_terminal row back to pending,
-- due now, so the next node-runtime run reads them again.
-- Additive only: UPDATE statements, no schema change.
-- Retention unchanged: docs/RETENTION.md (node_runtime_posts).

-- The knob of src/ingest/node-runtime.ts NODE_DEFAULTS.pre_announcement_max_days.
-- An edited value is kept.
UPDATE sources SET config_json = json_set(config_json, '$.pre_announcement_max_days', 30)
WHERE id = 'node-runtime' AND json_extract(config_json, '$.pre_announcement_max_days') IS NULL;

-- The two posts and the failed_terminal rows: pending, 0 reads, due now.
-- The %f format gives SS.SSS, the format of toISOString, so the due read
-- (next_check_at <= now) selects them on the next run.
UPDATE node_runtime_posts
SET state = 'pending', attempts = 0, last_error = NULL,
    next_check_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE url IN ('https://nodejs.org/en/blog/vulnerability/december-2026-security-releases', 'https://nodejs.org/en/blog/vulnerability/november-2026-security-releases')
   OR (state = 'failed' AND next_check_at IS NULL);

-- The stale warning of the old read cap.
UPDATE sources SET last_warning = NULL
WHERE id = 'node-runtime' AND last_warning LIKE '%pre-announcement with no release after%';
