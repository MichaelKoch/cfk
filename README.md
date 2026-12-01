# cfk

Flink SQL with **Confluent Manager for Apache Flink (CMF) 2.5.1** on Kubernetes (minikube): one shared Flink 2.3 session cluster, SQL statements through the CMF REST API, the CMF resources defined as Confluent for Kubernetes (CFK) custom resources.

| Tables | Where | Confluent support | Docs |
|---|---|---|---|
| Kafka + Schema Registry | Confluent Cloud, catalog `cloud`.`kafka` | ✅ built in | [doc/sql-gateway.md](doc/sql-gateway.md) |
| `filesystem`: `csv`, `json`, `parquet` | Azure Blob (`abfs://`), environment catalog `_env_catalog` | ⚠️ customer code (open-source connector as CMF artifact, 3 CMF workarounds) | [doc/artifacts.md](doc/artifacts.md) |
| `jdbc` | existing PostgreSQL, `_env_catalog` (no JDBC catalog in CMF: [gap](doc/catalogs.md)) | ⚠️ customer code | [doc/artifacts.md](doc/artifacts.md) |

Built into CMF 2.5.1 SQL: connectors `kafka`, `upsert-kafka`, `datagen`, `faker`, `print`, `blackhole`; formats `avro-registry`, `json-registry`, `proto-registry` (+ Debezium variants), `raw`; models `openai`, `triton`.

## Quick start

```bash
cp helm/secrets.example.yaml helm/secrets.yaml   # Confluent Cloud API keys (git-ignored); optional
echo '<Azure connection string>' > azure-storage.txt   # Azure Blob for artifacts and files (git-ignored); optional
local/minikube.sh check   # prerequisites
local/minikube.sh all     # minikube + CMF + CFK + chart + artifacts + e2e test
```

SQL: `POST http://<minikube ip>:30080/cmf/api/v1/environments/catalog/statements` (pool `shared`), the CMF web UI on the same port, or the [VS Code extension](doc/vscode-extension.md).

## Layout

| Path | Content |
|---|---|
| [control-plane/](control-plane) | Values for Confluent's charts: CP Flink Kubernetes Operator, CMF, CFK (namespace `confluent-control-plane`) |
| [helm/](helm) | Chart `sql-shared`: CMF Environment `catalog`, SHARED pool `shared`, Confluent Cloud catalog, as CFK resources (namespace `confluent-sql-shared`) |
| [local/](local) | `minikube.sh` (check, up, deploy, test, status, delete), `merge-jars.py` (merged artifacts) |
| [tests/cmf-rest-e2e/](tests/cmf-rest-e2e) | End-to-end test through the CMF REST API |
| [client/vscode/](client/vscode) | VS Code extension for Flink SQL |

## Requirement: CFK Flink and CMF Day-2 operations

CFK syncs the chart's resources to CMF only with its Flink/CMF Day-2 and Flink SQL controllers on (CFK 3.3.0+, here 3.4.1):

- **Helm** ([control-plane/confluent-for-kubernetes.yaml](control-plane/confluent-for-kubernetes.yaml)): `enableCMFDay2Ops: true` (default), `enableFlinkSQL: true` (off by default), `namespaceList: [confluent-sql-shared]`.
- **OperatorHub (OLM):** set `ENABLE_CMF_DAY2_OPS=true` in the Subscription's `spec.config.env`.

Check: `kubectl -n confluent-sql-shared get flinkenvironment,flinkcomputepool` shows `CMFSYNC.STATUS Created`.

## Docs

[architecture](doc/architecture.md) · [minikube setup](doc/local-cluster.md) · [control plane](doc/control-plane.md) · [Helm chart](doc/helm-chart.md) · [SQL on CMF](doc/sql-gateway.md) · [artifacts: filesystem and JDBC](doc/artifacts.md) · [CMF vs. open-source Flink](doc/catalogs.md) · [CMF vs. OSS operator (briefing)](doc/cmf-vs-oss-operator.md) · [images](doc/images.md) · [VS Code extension](doc/vscode-extension.md) ([CMF SQL API](doc/cmf-rest-sql-api.md))

Development: [AGENTS.md](AGENTS.md).
