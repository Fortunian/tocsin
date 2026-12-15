-- TCS-128: vendor appliance sources (rollout #123): Fortinet, Cisco, Palo Alto CSAF.
-- Additive only: 3 new ledger tables, 3 indexes, seed rows with INSERT OR IGNORE.
-- No DROP, no column change. A re-run adds no row and edits no row.
--
-- vendor_<v>_docs: one row per CSAF document listed in the vendor changes.csv.
--   Writer: src/ingest/csaf.ts (csafIngester). Readers: the same ingester (due
--   reads) and GET /v1/status and /status (ledgerSql, src/ingest/ledgers.ts).
-- Indexes and the query each one serves:
--   PRIMARY KEY (doc_id)      upsertPending ON CONFLICT(doc_id); setState WHERE doc_id = ?
--   idx_<t>_state_next        duePending  WHERE state = 'pending' ORDER BY next_check_at LIMIT ?
--                             dueFailed   WHERE state = 'failed' AND next_check_at <= ? ORDER BY next_check_at LIMIT ?
--                             ledgerSql   GROUP BY state (covering)
-- EXPLAIN QUERY PLAN proof at 10,000 seeded rows per table: tests/routes/ledger-plan.tcs-128.test.ts.
-- Rows in 12 months: Cisco about 3,000 documents of history, Fortinet about
-- 2,500, Palo Alto about 1,000; under 10,000 each.
-- Retention (docs/RETENTION.md): one row per vendor document, bounded by the
-- vendor's own advisory count; rows are updated in place, never appended, so
-- no delete job. A document the vendor withdraws keeps its last state.
CREATE TABLE IF NOT EXISTS vendor_fortinet_docs (
  doc_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('ok','empty','pending','failed')),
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
  state TEXT NOT NULL CHECK (state IN ('ok','empty','pending','failed')),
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
  state TEXT NOT NULL CHECK (state IN ('ok','empty','pending','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT,
  last_error TEXT,
  checked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vendor_paloalto_docs_state_next ON vendor_paloalto_docs (state, next_check_at);

-- Catalog rows. comparator names are in src/check/match/appliance.ts (TCS-128 T2).
-- ASA versions (9.18.4, 9.16.3.23) are dotted numbers inside the iosxe grammar.
INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES
  ('fortinet:fortios', 'FortiOS', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('fortinet:fortimanager', 'FortiManager', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('fortinet:fortiproxy', 'FortiProxy', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('cisco:ios_xe', 'Cisco IOS XE', 'appliance', 'iosxe', 1, '2026-12-15T00:00:00Z'),
  ('cisco:adaptive_security_appliance_software', 'Cisco ASA Software', 'appliance', 'iosxe', 1, '2026-12-15T00:00:00Z'),
  ('paloaltonetworks:pan-os', 'PAN-OS', 'appliance', 'panos', 1, '2026-12-15T00:00:00Z'),
  ('paloaltonetworks:globalprotect', 'GlobalProtect', 'appliance', 'panos', 1, '2026-12-15T00:00:00Z');

-- Aliases (trimmed, lowercased): the catalog id, the display name, and the CSAF
-- product names. T1 could not fetch live fixtures (egress 403), so the CSAF
-- names are the vendors' published product names; a later migration adds any
-- name a real document shows that does not resolve.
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
  ('cisco ios xe', 'cisco:ios_xe'),
  ('ios xe', 'cisco:ios_xe'),
  ('ios-xe', 'cisco:ios_xe'),
  ('cisco ios xe software', 'cisco:ios_xe'),
  ('cisco:adaptive_security_appliance_software', 'cisco:adaptive_security_appliance_software'),
  ('cisco asa software', 'cisco:adaptive_security_appliance_software'),
  ('asa', 'cisco:adaptive_security_appliance_software'),
  ('cisco asa', 'cisco:adaptive_security_appliance_software'),
  ('cisco adaptive security appliance (asa) software', 'cisco:adaptive_security_appliance_software'),
  ('cisco adaptive security appliance software', 'cisco:adaptive_security_appliance_software'),
  ('paloaltonetworks:pan-os', 'paloaltonetworks:pan-os'),
  ('pan-os', 'paloaltonetworks:pan-os'),
  ('panos', 'paloaltonetworks:pan-os'),
  ('palo alto networks pan-os', 'paloaltonetworks:pan-os'),
  ('paloaltonetworks:globalprotect', 'paloaltonetworks:globalprotect'),
  ('globalprotect', 'paloaltonetworks:globalprotect'),
  ('palo alto networks globalprotect', 'paloaltonetworks:globalprotect'),
  ('globalprotect app', 'paloaltonetworks:globalprotect');

-- Sources. Each key is a knob with a code fallback in src/ingest/csaf.ts (DEFAULTS)
-- and src/ingest/d1-retry.ts (D1_RETRY_DEFAULTS). cursor "" reads the whole index.
INSERT OR IGNORE INTO sources (id, kind, enabled, config_json) VALUES
  ('vendor-cisco', 'vendor-cisco', 1, '{"index_url":"https://www.cisco.com/.well-known/csaf/changes.csv","cursor":"","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}'),
  ('vendor-fortinet', 'vendor-fortinet', 1, '{"index_url":"https://filestore.fortinet.com/fortiguard/rss/ir.xml","cursor":"","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}'),
  ('vendor-paloalto', 'vendor-paloalto', 1, '{"index_url":"https://security.paloaltonetworks.com/json/","doc_url_base":"https://security.paloaltonetworks.com/csaf/","cursor":"","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}');
