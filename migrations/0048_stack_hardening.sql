-- TCS-140: the stack YAML reader (src/watchlists/stack.ts) refuses a line over
-- this many characters. Settings row only, additive, no table and no index.
-- INSERT OR IGNORE keeps a re-run safe and never overwrites an edited value.
-- Code fallback: FALLBACK_STACK_MAX_LINE_CHARS in src/watchlists/stack.ts.
INSERT OR IGNORE INTO settings (key, value) VALUES ('watchlists.stack_max_line_chars', '1000');
