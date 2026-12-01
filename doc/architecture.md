# Architecture

![Architecture](architecture.svg)

Hand-written SVG (1600×900), edit directly.

| Area | Content | Details |
|---|---|---|
| Cluster | minikube, 1 node, 8 CPU / 20 GiB (allocatable 7.5 / 19 GiB) | [local-cluster.md](local-cluster.md) |
| `confluent-control-plane` | CFK 3.4.1 (Flink/CMF controllers), CMF 2.5.1 (REST + UI NodePort 30080, Flink 2.3 compiler, environment catalog, compile worker with artifacts), Flink operator 1.16.1-cp2, Azurite 3.38.0 (artifact store `wasb://`, Service `cmfartifacts:80`: connector/format JARs, plans; downloaded by the session cluster for each statement) | [control-plane.md](control-plane.md) |
| `confluent-sql-shared` | Chart `sql-shared`: Environment `catalog` + SHARED pool `shared` → one Flink 2.3 session cluster for all statements | [helm-chart.md](helm-chart.md), [sql-gateway.md](sql-gateway.md) |
| Confluent Cloud | Kafka + Schema Registry as catalog `cloud`.`kafka`; keys from `helm/secrets.yaml` | [sql-gateway.md](sql-gateway.md#confluent-cloud-credentials) |
| Azure Blob | ADLS Gen2 (`abfs://`): files of the `filesystem` tables (`csv`, `json`, `parquet`), read and written by the TaskManagers; optional, key from `azure-storage.txt` | [artifacts.md](artifacts.md) |
| PostgreSQL | Existing server, read by the TaskManagers through `jdbc` tables | [artifacts.md](artifacts.md#limits) |

Keep the SVG in sync with `control-plane/`, `helm/` and `local/`: components, namespaces, versions, ports and connections change together with it.
