-- TCS-124: the product catalog (rollout #123, wave 1 of 6) and the cvelist source.
-- Additive only: 2 new tables, 1 index, seed rows with INSERT OR IGNORE. No DROP,
-- no column change. A re-run adds no row and edits no row.
--
-- product_catalog: one row per product we watch. id is the CPE "vendor:product".
--   family (software|appliance|os) and comparator (a name of the comparator map)
--   are validated in code (the comparator map in src/check/match/index.ts,
--   T5 of TCS-124). There is no CHECK list, because both sets grow.
-- product_aliases: every name that resolves to a catalog row, stored in
--   trimmed, lowercased form, so a lookup with the same
--   function matches any case (D17). Three kinds of alias:
--   1. the catalog id itself ("f5:nginx");
--   2. the names a user types ("nginx", "postgres", "httpd", "k8s");
--   3. one CNA pair alias "<cna vendor>|<cna product>" per real CVE 5 record
--      read. A CNA entry resolves only through this exact pair or through a CPE
--      that is a catalog id, never through its product name alone.
--
-- The CNA pair aliases below come from these real CVE 5 records (CNA container,
-- affected[].vendor / affected[].product), read from CVEProject/cvelistV5 on
-- 2026-12-15 (the first 5 by the TCS-124 PLAN stage, the other 16 by the
-- TCS-124 repair round):
--   CVE-2024-7347   vendor "F5"                          product "NGINX Open Source"
--   CVE-2024-10979  vendor "n/a"                         product "PostgreSQL"
--   CVE-2024-5535   vendor "OpenSSL"                     product "OpenSSL"
--   CVE-2024-38476  vendor "Apache Software Foundation"  product "Apache HTTP Server"
--   CVE-2021-23017  vendor "n/a"                         product "Nginx Web Server, Nginx Plus"
--     (read by the PLAN stage and recorded in tests/fixtures/cvelist/; its
--     versions are free text, so its row says "check the advisory")
--   CVE-2024-21096  vendor "Oracle Corporation"          product "MySQL Server"
--   CVE-2023-52969  vendor "MariaDB"                     product "MariaDB"
--   CVE-2024-31449  vendor "redis"                       product "redis"
--   CVE-2024-1351   vendor "MongoDB Inc"                 product "MongoDB Server"
--   CVE-2025-32728  vendor "OpenBSD"                     product "OpenSSH"
--   CVE-2025-11230  vendor "HAProxy Technologies"        product "HAProxy Community Edition"
--   CVE-2023-2727   vendor "Kubernetes"                  product "Kubernetes"
--   CVE-2024-24557  vendor "moby"                        product "moby"
--   CVE-2024-40635  vendor "containerd"                  product "containerd"
--   CVE-2024-23450  vendor "Elastic"                     product "Elasticsearch"
--   CVE-2023-46118  vendor "rabbitmq"                    product "rabbitmq-server"
--   CVE-2024-27309  vendor "Apache Software Foundation"  product "Apache Kafka"
--   CVE-2024-9264   vendor "Grafana"                     product "Grafana"
--   CVE-2023-7028   vendor "GitLab"                      product "GitLab"
--   CVE-2024-23897  vendor "Jenkins Project"             product "Jenkins"
--   CVE-2024-2048   vendor "HashiCorp"                   product "Vault"
-- Each catalog id is the CPE "vendor:product" of a fetched record: a cpes[]
-- entry of the CVE 5 record (CNA or CISA ADP container), or else the NVD CVE
-- API 2.0 configurations of the same CVE (services.nvd.nist.gov, 2026-12-15):
--   f5:nginx (NVD CVE-2021-23017; NVD names CVE-2024-7347 f5:nginx_open_source),
--   postgresql:postgresql (ADP CVE-2024-10979),
--   oracle:mysql (NVD CVE-2024-21096; the CNA cpes say oracle:mysql_server),
--   mariadb:mariadb (NVD CVE-2022-27376), redis:redis (ADP CVE-2024-31449),
--   mongodb:mongodb (ADP CVE-2024-1351), openssl:openssl (ADP CVE-2024-5535),
--   openbsd:openssh (ADP CVE-2024-39894), apache:http_server (NVD CVE-2024-38476),
--   haproxy:haproxy (ADP CVE-2024-45506), kubernetes:kubernetes (NVD CVE-2023-2727),
--   mobyproject:moby (NVD CVE-2024-24557), linuxfoundation:containerd (NVD
--   CVE-2024-40635), elastic:elasticsearch (NVD CVE-2024-23450), vmware:rabbitmq
--   (NVD CVE-2023-46118), apache:kafka (ADP CVE-2024-27309), grafana:grafana
--   (ADP CVE-2024-9264), gitlab:gitlab (CNA CVE-2023-7028), jenkins:jenkins
--   (ADP CVE-2024-23897), hashicorp:vault (ADP CVE-2024-2048).
-- A CNA that names a product differently (for example "Kubernetes"/"kubelet",
-- "rabbitmq"/"rabbitmq-java-client") does not resolve until a later migration
-- adds that exact pair from a real record.
-- Readers:
--   the cvelist ingester (src/ingest/cvelist.ts) resolves the CNA pair keys of
--     a delta batch with one alias read (alias IN (...));
--   POST /v1/check resolves the product names of a request with the same SQL
--     and reads the candidate advisories by the resolved product ids.
-- Indexes and the query each one serves:
--   product_aliases PRIMARY KEY (alias)  json_each(?) k CROSS JOIN product_aliases a ON a.alias = k.value
--                                        (the request keys drive the join: one PK seek per key)
--   product_catalog PRIMARY KEY (id)     JOIN product_catalog c ON c.id = a.product_id
--   idx_product_aliases_product_id       WHERE product_id = ?: the aliases of one
--                                        product (the ticket asks for this index)
-- EXPLAIN QUERY PLAN proof at 130,000 + 50,000 seeded advisories:
--   tests/routes/check-plan.tcs-124.test.ts.
-- Rows in 12 months: product_catalog under 200 (6 waves of about 20 to 40
-- products), product_aliases under 3,000.
-- Retention (docs/RETENTION.md): fixed reference rows, no delete job, the same
-- rule as sources. A product is switched off with enabled = 0, never deleted.
CREATE TABLE IF NOT EXISTS product_catalog (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  family TEXT NOT NULL,
  comparator TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_aliases (
  alias TEXT PRIMARY KEY,
  product_id TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_product_aliases_product_id ON product_aliases (product_id);

INSERT OR IGNORE INTO product_catalog (id, display_name, family, comparator, enabled, added_at) VALUES
  ('f5:nginx', 'nginx', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('postgresql:postgresql', 'PostgreSQL', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('oracle:mysql', 'MySQL', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('mariadb:mariadb', 'MariaDB', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('redis:redis', 'Redis', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('mongodb:mongodb', 'MongoDB', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('openssl:openssl', 'OpenSSL', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('openbsd:openssh', 'OpenSSH', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('apache:http_server', 'Apache HTTP Server', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('haproxy:haproxy', 'HAProxy', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('kubernetes:kubernetes', 'Kubernetes', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('mobyproject:moby', 'Docker Engine', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('linuxfoundation:containerd', 'containerd', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('elastic:elasticsearch', 'Elasticsearch', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('vmware:rabbitmq', 'RabbitMQ', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('apache:kafka', 'Apache Kafka', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('grafana:grafana', 'Grafana', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('gitlab:gitlab', 'GitLab', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('jenkins:jenkins', 'Jenkins', 'software', 'dotted', 1, '2026-12-15T00:00:00Z'),
  ('hashicorp:vault', 'HashiCorp Vault', 'software', 'dotted', 1, '2026-12-15T00:00:00Z');

-- Kind 1: the catalog id itself.
INSERT OR IGNORE INTO product_aliases (alias, product_id) SELECT id, id FROM product_catalog WHERE id IN (
  'f5:nginx', 'postgresql:postgresql', 'oracle:mysql', 'mariadb:mariadb', 'redis:redis',
  'mongodb:mongodb', 'openssl:openssl', 'openbsd:openssh', 'apache:http_server', 'haproxy:haproxy',
  'kubernetes:kubernetes', 'mobyproject:moby', 'linuxfoundation:containerd', 'elastic:elasticsearch',
  'vmware:rabbitmq', 'apache:kafka', 'grafana:grafana', 'gitlab:gitlab', 'jenkins:jenkins', 'hashicorp:vault'
);

-- Kind 2: the names a user types (trimmed, lowercased).
INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES
  ('nginx', 'f5:nginx'),
  ('postgres', 'postgresql:postgresql'),
  ('postgresql', 'postgresql:postgresql'),
  ('mysql', 'oracle:mysql'),
  ('mysql server', 'oracle:mysql'),
  ('mariadb', 'mariadb:mariadb'),
  ('redis', 'redis:redis'),
  ('mongodb', 'mongodb:mongodb'),
  ('mongo', 'mongodb:mongodb'),
  ('openssl', 'openssl:openssl'),
  ('openssh', 'openbsd:openssh'),
  ('httpd', 'apache:http_server'),
  ('apache2', 'apache:http_server'),
  ('apache httpd', 'apache:http_server'),
  ('apache http server', 'apache:http_server'),
  ('haproxy', 'haproxy:haproxy'),
  ('kubernetes', 'kubernetes:kubernetes'),
  ('k8s', 'kubernetes:kubernetes'),
  ('docker', 'mobyproject:moby'),
  ('docker engine', 'mobyproject:moby'),
  ('moby', 'mobyproject:moby'),
  ('containerd', 'linuxfoundation:containerd'),
  ('elasticsearch', 'elastic:elasticsearch'),
  ('rabbitmq', 'vmware:rabbitmq'),
  ('kafka', 'apache:kafka'),
  ('apache kafka', 'apache:kafka'),
  ('grafana', 'grafana:grafana'),
  ('gitlab', 'gitlab:gitlab'),
  ('jenkins', 'jenkins:jenkins'),
  ('vault', 'hashicorp:vault'),
  ('hashicorp vault', 'hashicorp:vault');

-- Kind 3: CNA pair aliases ("<vendor>|<product>", trimmed, lowercased), from the records in the header.
INSERT OR IGNORE INTO product_aliases (alias, product_id) VALUES
  ('f5|nginx open source', 'f5:nginx'),
  ('n/a|postgresql', 'postgresql:postgresql'),
  ('openssl|openssl', 'openssl:openssl'),
  ('apache software foundation|apache http server', 'apache:http_server'),
  ('n/a|nginx web server, nginx plus', 'f5:nginx'),
  ('oracle corporation|mysql server', 'oracle:mysql'),
  ('mariadb|mariadb', 'mariadb:mariadb'),
  ('redis|redis', 'redis:redis'),
  ('mongodb inc|mongodb server', 'mongodb:mongodb'),
  ('openbsd|openssh', 'openbsd:openssh'),
  ('haproxy technologies|haproxy community edition', 'haproxy:haproxy'),
  ('kubernetes|kubernetes', 'kubernetes:kubernetes'),
  ('moby|moby', 'mobyproject:moby'),
  ('containerd|containerd', 'linuxfoundation:containerd'),
  ('elastic|elasticsearch', 'elastic:elasticsearch'),
  ('rabbitmq|rabbitmq-server', 'vmware:rabbitmq'),
  ('apache software foundation|apache kafka', 'apache:kafka'),
  ('grafana|grafana', 'grafana:grafana'),
  ('gitlab|gitlab', 'gitlab:gitlab'),
  ('jenkins project|jenkins', 'jenkins:jenkins'),
  ('hashicorp|vault', 'hashicorp:vault');

-- The cvelist source (TCS-124 r2). It reads cves/delta.json of
-- CVEProject/cvelistV5 and only the changes newer than config_json.cursor.
-- Each key is a knob with a code fallback in src/ingest/cvelist.ts:
--   cursor               the fetchTime of the last delta read in full. The seed is
--                        the fetchTime of the real delta in
--                        tests/fixtures/cvelist/delta.json (2026-12-15T03:26:44.333Z).
--   max_writes_per_tick  advisory upserts per tick; the rest waits for the next tick.
-- coverage_since is the same instant: product coverage in POST /v1/check
-- starts there, because records published earlier are not read by the delta.
INSERT OR IGNORE INTO sources (id, kind, enabled, config_json, coverage_since) VALUES
  ('cvelist', 'cvelist', 1, '{"cursor":"2026-12-15T03:26:44.333Z","max_writes_per_tick":200}', '2026-12-15T03:26:44.333Z');
