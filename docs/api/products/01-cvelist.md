<!-- Rollout #123 wave 1 (TCS-124): product checks and the cvelist source. -->
### Self-hosted products

A self-hosted product (nginx, PostgreSQL, Redis and the rest of the catalog below) is a dependency with the ecosystem `product`. The name is a product alias (`nginx`, `postgres`, `httpd`, `k8s`) or the catalog id `vendor:product` (`f5:nginx`). The name is matched without case and without outer spaces.

```
curl -H "Content-Type: application/json" -d '{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.25.3"}]}' https://tocsin.sh/v1/check
```

An affected item reports your own dependency (`{ "ecosystem": "product", "name": "nginx", ... }`). A name with no catalog entry is in `skipped` with the reason `unknown_product`, never counted as clean. A product advisory whose CNA gave a version text that does not parse is kept, and a check against it is in `skipped` with the reason `invalid_range` and its id in `advisory_ids`: it may affect you, so read the advisory.

Product history is partial. `coverage` has `{ "ecosystem": "product", "since": ..., "complete": false }`, where `since` is the start of the cvelist cursor. A product with no finding is in `skipped` as `partial_coverage`, never counted as clean.

The catalog has 20 products: nginx, PostgreSQL, MySQL, MariaDB, Redis, MongoDB, OpenSSL, OpenSSH, Apache HTTP Server, HAProxy, Kubernetes, Docker Engine, containerd, Elasticsearch, RabbitMQ, Apache Kafka, Grafana, GitLab, Jenkins and HashiCorp Vault.

The source is `cvelist`: the CVE records of the official [CVEProject/cvelistV5](https://github.com/CVEProject/cvelistV5) repository, read commit by commit. A record is stored for a catalog product only when its CNA vendor and product pair, or one of its CPEs, names that product. One CVE that affects 2 catalog products is 2 advisories with the same `cve_primary`.
