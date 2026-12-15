-- TCS-128: vendor appliance sources (rollout #123): vendor-fortinet,
-- vendor-cisco, vendor-paloalto. Additive only: 3 new ledger tables, 3
-- indexes, seed rows with INSERT OR IGNORE. No DROP, no column change.
--
-- Tables looked at: python_runtime_records and node_runtime_posts are the
-- ledgers of other sources (one row per their own upstream id); one ledger
-- per source is the pattern src/ingest/ledgers.ts reads, so each vendor gets
-- its own table with the same state/attempts/next_check_at shape.
--
-- vendor_<v>_docs: one row per CSAF document path of the vendor's changes.csv.
--   Writer: src/ingest/csaf.ts (enqueue, mark). Readers: src/ingest/csaf.ts
--   (due rows) and GET /v1/status (ledgerSql, src/ingest/ledgers.ts).
-- Indexes and the query each one serves:
--   PRIMARY KEY (doc_id)            enqueue ON CONFLICT(doc_id); mark WHERE doc_id = ?
--   idx_<t>_state_next              WHERE state IN ('pending','failed') AND next_check_at <= ?
--                                   ORDER BY next_check_at LIMIT ?  (due read)
--                                   SELECT state, COUNT(*) ... GROUP BY state  (status ledger)
-- EXPLAIN QUERY PLAN proof: tests/routes/ledger-plan.tcs-128.test.ts.
-- Rows in 12 months: Cisco about 3,000 documents of history, Fortinet about
-- 2,500, Palo Alto about 1,000; under 10,000 each.
-- Retention (docs/RETENTION.md): rows are kept forever, the same as
-- advisories. The vendor's document set limits the row count. If a row is
-- deleted, the ingester reads that document again. No delete job.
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

-- Appliance catalog rows (comparators from src/check/match/appliance.ts).
INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES
  ('fortinet:fortios', 'FortiOS', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('fortinet:fortimanager', 'FortiManager', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('fortinet:fortiproxy', 'FortiProxy', 'appliance', 'fortios', 1, '2026-12-15T00:00:00Z'),
  ('cisco:ios_xe', 'Cisco IOS XE', 'appliance', 'iosxe', 1, '2026-12-15T00:00:00Z'),
  ('cisco:adaptive_security_appliance_software', 'Cisco ASA', 'appliance', 'iosxe', 1, '2026-12-15T00:00:00Z'),
  ('paloaltonetworks:pan-os', 'PAN-OS', 'appliance', 'panos', 1, '2026-12-15T00:00:00Z'),
  ('paloaltonetworks:globalprotect', 'GlobalProtect', 'appliance', 'panos', 1, '2026-12-15T00:00:00Z');

-- Aliases (trimmed, lowercased): the id, the display name, and the CSAF
-- product_tree names ("<product>" and "<vendor> <product>").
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
  ('cisco cisco ios xe software', 'cisco:ios_xe'),
  ('cisco:adaptive_security_appliance_software', 'cisco:adaptive_security_appliance_software'),
  ('asa', 'cisco:adaptive_security_appliance_software'),
  ('cisco asa', 'cisco:adaptive_security_appliance_software'),
  ('cisco adaptive security appliance (asa) software', 'cisco:adaptive_security_appliance_software'),
  ('cisco cisco adaptive security appliance (asa) software', 'cisco:adaptive_security_appliance_software'),
  ('paloaltonetworks:pan-os', 'paloaltonetworks:pan-os'),
  ('pan-os', 'paloaltonetworks:pan-os'),
  ('palo alto networks pan-os', 'paloaltonetworks:pan-os'),
  ('paloaltonetworks:globalprotect', 'paloaltonetworks:globalprotect'),
  ('globalprotect', 'paloaltonetworks:globalprotect'),
  ('palo alto networks globalprotect', 'paloaltonetworks:globalprotect');

-- Sources. Each key is a knob with a code fallback in src/ingest/csaf.ts and
-- src/ingest/vendor-<v>.ts: index_url, doc_url_base, cursor (last changes.csv
-- timestamp queued), max_docs_per_tick, max_writes_per_tick, retry_after_s,
-- max_attempts, d1_retry_attempts, d1_retry_base_ms.
INSERT OR IGNORE INTO sources (id, kind, enabled, config_json) VALUES
  ('vendor-fortinet', 'vendor-fortinet', 1, '{"index_url":"https://filestore.fortinet.com/fortiguard/psirt/csaf/changes.csv","doc_url_base":"https://filestore.fortinet.com/fortiguard/psirt/csaf/","cursor":"","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}'),
  ('vendor-cisco', 'vendor-cisco', 1, '{"index_url":"https://www.cisco.com/.well-known/csaf/changes.csv","doc_url_base":"https://www.cisco.com/.well-known/csaf/","cursor":"","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}'),
  ('vendor-paloalto', 'vendor-paloalto', 1, '{"index_url":"https://security.paloaltonetworks.com/csaf/changes.csv","doc_url_base":"https://security.paloaltonetworks.com/csaf/","cursor":"","max_docs_per_tick":20,"max_writes_per_tick":200,"retry_after_s":21600,"max_attempts":5,"d1_retry_attempts":5,"d1_retry_base_ms":1000}');
