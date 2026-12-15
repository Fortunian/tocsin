# Tocsin for infrastructure

Tocsin checks the server products you run, not only packages. Send a product name and a version, and Tocsin answers the advisories that affect that version, with the fixed version.

```
curl -H "Content-Type: application/json" -d '{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.20.0"}]}' https://tocsin.sh/v1/check
```

## What it covers

The product catalog lists about 175 server products: web servers and proxies (nginx, Apache HTTP Server, HAProxy, Traefik, Caddy, Envoy), data stores (PostgreSQL, MySQL, Redis, MongoDB, Elasticsearch), platforms (Kubernetes, Docker Engine, etcd, Consul, Vault), CI and code hosts (GitLab, Jenkins, Gitea), monitoring (Grafana, Prometheus, Zabbix), apps (WordPress, Nextcloud, Keycloak, MinIO) and network appliances (FortiOS, Cisco IOS XE, PAN-OS). Find a name with `GET /v1/products?q=<prefix>`.

## Where the data comes from

- [CVE List v5](https://github.com/CVEProject/cvelistV5): every CVE record, read every 10 minutes, and once in full for history.
- [NVD](https://nvd.nist.gov/developers/vulnerabilities): the CPE version ranges of each CVE, joined to the CVE List row of the same product.
- Vendor advisories: Fortinet, Cisco and Palo Alto Networks.
- [CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog): the exploited flag.

A CVE whose versions are given only as text is stored as "check the advisory", never as a clean result.

## Watch a server stack

1. Get an API key and make a watch list (see [the API docs](/docs)).
2. Upload your stack: `POST /v1/watchlists/{id}/stack` with `{"items": [{"product": "nginx", "version": "1.20.0"}]}`, or run `npx tocsin stack watch --webhook <url>` on the server.
3. A new advisory for a product and version you run sends one signed webhook.

Old advisories never alert. An advisory published more than 30 days before your upload is recorded as skipped, so the history backfill does not flood your webhook.
