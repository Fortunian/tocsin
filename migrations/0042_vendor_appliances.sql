-- TCS-128: network appliances (rollout #123, wave 5 of 6). Sources
-- vendor-fortinet, vendor-cisco and vendor-paloalto, their 3 ledger tables,
-- 7 catalog rows of family 'appliance' and their aliases.
-- Additive only: 3 new tables, 3 indexes, seed rows with INSERT OR IGNORE.
-- No DROP, no column change. A re-run adds no row and edits no row.
--
-- Ledger tables: one row per vendor CSAF document id. ok and empty are
-- terminal until the vendor index shows a newer updated_at (then the row goes
-- back to pending). pending waits for the next tick. failed retries after
-- retry_after_s up to max_attempts and is then terminal (next_check_at NULL).
-- Writer: src/ingest/csaf.ts (runCsafIngester). Readers: the same ingester
-- (due reads) and GET /v1/status, /status (grouped counts, ledgerSql).
-- Indexes and the query each one serves:
--   PRIMARY KEY (doc_id)          INSERT ... ON CONFLICT(doc_id) (index enqueue), UPDATE ... WHERE doc_id = ?
--   idx_<t>_state_next            WHERE state = 'pending' LIMIT ? (due read 1);
--                                 WHERE state = 'failed' AND next_check_at <= ? ORDER BY next_check_at LIMIT ? (due read 2);
--                                 SELECT state, COUNT(*) ... GROUP BY state (status counts)
-- EXPLAIN QUERY PLAN proof at 10,000 seeded rows per table:
--   tests/routes/ledger-plan.tcs-128.test.ts.
-- Rows in 12 months: Cisco about 3,000 (full CSAF history), Fortinet about
-- 2,500, Palo Alto about 1,000; under 10,000 each.
-- Retention (docs/RETENTION.md): kept, bounded by the vendor document count,
-- the same rule as python_runtime_records. No delete job: a deleted row would
-- make the next index read fetch the document again.
--
-- Catalog ids are the CPE vendor:product names, so the rows meet the cvelist
-- and NVD rows of the same CVE. Aliases: the id, the display name and the
-- CSAF product names of the real documents in tests/fixtures/vendor-*/
-- (trimmed, lowercased).
CREATE TABLE IF NOT EXISTS vendor_fortinet_docs (
  doc_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('ok', 'empty', 'pending', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT,
  last_error TEXT,
  checked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vendor_fortinet_docs_state_next ON vendor_fortinet_docs (state, next_check_at);

CREATE TABLE IF NOT EXISTS vendor_cisco_docs (
  doc_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('ok', 'empty', 'pending', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT,
  last_error TEXT,
  checked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vendor_cisco_docs_state_next ON vendor_cisco_docs (state, next_check_at);

CREATE TABLE IF NOT EXISTS vendor_paloalto_docs (
  doc_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('ok', 'empty', 'pending', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT,
  last_error TEXT,
  checked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vendor_paloalto_docs_state_next ON vendor_paloalto_docs (state, next_check_at);

INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES
  ('fortinet:fortios', 'FortiOS', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('fortinet:fortimanager', 'FortiManager', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('fortinet:fortiproxy', 'FortiProxy', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('cisco:ios_xe', 'Cisco IOS XE', 'appliance', 'iosxe', 1, '2026-12-15T00:00:00Z'),
  ('cisco:adaptive_security_appliance_software', 'Cisco ASA', 'appliance', 'iosxe', 1, '2026-12-15T00:00:00Z'),
  ('paloaltonetworks:pan-os', 'PAN-OS', 'appliance', 'panos', 1, '2026-12-15T00:00:00Z'),
  ('paloaltonetworks:globalprotect', 'GlobalProtect', 'appliance', 'panos', 1, '2026-12-15T00:00:00Z');

INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES
  ('fortinet:fortios', 'fortinet:fortios'),
  ('fortios', 'fortinet:fortios'),
  ('fortinet fortios', 'fortinet:fortios'),
  ('fortinet:fortimanager', 'fortinet:fortimanager'),
  ('fortimanager', 'fortinet:fortimanager'),
  ('fortinet fortimanager', 'fortinet:fortimanager'),
  ('fortinet:fortiproxy', 'fortinet:fortiproxy'),
  ('fortiproxy', 'fortinet:fortiproxy'),
  ('fortinet fortiproxy', 'fortinet:fortiproxy'),
  ('cisco:ios_xe', 'cisco:ios_xe'),
  ('ios xe', 'cisco:ios_xe'),
  ('cisco ios xe', 'cisco:ios_xe'),
  ('cisco ios xe software', 'cisco:ios_xe'),
  ('cisco:adaptive_security_appliance_software', 'cisco:adaptive_security_appliance_software'),
  ('asa', 'cisco:adaptive_security_appliance_software'),
  ('cisco asa', 'cisco:adaptive_security_appliance_software'),
  ('cisco adaptive security appliance software', 'cisco:adaptive_security_appliance_software'),
  ('cisco adaptive security appliance (asa) software', 'cisco:adaptive_security_appliance_software'),
  ('paloaltonetworks:pan-os', 'paloaltonetworks:pan-os'),
  ('pan-os', 'paloaltonetworks:pan-os'),
  ('panos', 'paloaltonetworks:pan-os'),
  ('palo alto networks pan-os', 'paloaltonetworks:pan-os'),
  ('paloaltonetworks:globalprotect', 'paloaltonetworks:globalprotect'),
  ('globalprotect', 'paloaltonetworks:globalprotect'),
  ('globalprotect app', 'paloaltonetworks:globalprotect'),
  ('palo alto networks globalprotect', 'paloaltonetworks:globalprotect');

-- The 3 sources. Each config_json key is a knob with a code fallback in
-- src/ingest/csaf.ts (CSAF_DEFAULTS) or src/ingest/d1-retry.ts:
--   index_url            the vendor delta index (RSS, changes.csv, JSON list)
--   doc_url_base         the base URL of a document path or id (Cisco, Palo Alto)
--   cursor               the updated time of the last index entry put in the ledger;
--                        the seed is this migration's date (no history backfill)
--   max_docs_per_tick    document fetches per tick
--   max_writes_per_tick  advisory upserts per tick
--   retry_after_s        wait before a failed document is fetched again
--   max_attempts         fetch tries before a failed row is terminal
--   d1_retry_attempts, d1_retry_base_ms  D1 overload retry (TCS-110)
INSERT OR IGNORE INTO sources (id, kind, enabled, config_json, coverage_since) VALUES
  ('vendor-fortinet', 'vendor-fortinet', 1, '{"index_url":"https://filestore.fortinet.com/fortiguard/rss/ir.xml","cursor":"2026-12-15T00:00:00.000Z","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}', '2026-12-15T00:00:00.000Z'),
  ('vendor-cisco', 'vendor-cisco', 1, '{"index_url":"https://www.cisco.com/.well-known/csaf/changes.csv","doc_url_base":"https://www.cisco.com/.well-known/csaf/","cursor":"2026-12-15T00:00:00.000Z","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}', '2026-12-15T00:00:00.000Z'),
  ('vendor-paloalto', 'vendor-paloalto', 1, '{"index_url":"https://security.paloaltonetworks.com/json/","doc_url_base":"https://security.paloaltonetworks.com/csaf/","cursor":"2026-12-15T00:00:00.000Z","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}', '2026-12-15T00:00:00.000Z');
