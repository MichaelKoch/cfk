# Architecture

![Architecture](architecture.svg)

Source: [architecture.svg](architecture.svg) (hand-written SVG, landscape 1600×650). Edit it directly; no generator.

| Area | Content | Details |
|---|---|---|
| Cluster | Default minikube (profile and context `minikube`), 1 node, 6 CPU / 16 GiB container that also reports 6 CPU / 16 GiB as capacity; allocatable 5.5 CPU / 15 GiB | [local-cluster.md](local-cluster.md) |
| `confluent-control-plane` | CP Flink Kubernetes Operator and CMF from Confluent's upstream charts; CMF REST + web UI on NodePort 30080, Flink 2.3 compiler, environment catalog | [control-plane.md](control-plane.md) |
| `confluent-sql-shared` | Shared SQL gateway: CMF Environment + SHARED ComputePool `shared` (CMF REST resources) → one Flink 2.3 session cluster (`FlinkDeployment shared`) that runs all statements; catalogs `_env_confluent-sql-shared` (built-in connectors) and `cloud`.`kafka` | [sql-gateway.md](sql-gateway.md) |
| Confluent Cloud | Kafka cluster (SASL_SSL, bootstrap :9092) and Schema Registry (basic auth) as CMF Kafka catalog `cloud` / database `kafka`; credentials as CMF Secrets from the git-ignored `sql-shared/secrets.yaml` | [sql-gateway.md](sql-gateway.md#confluent-cloud-credentials) |
| Node taint | All pods (operator, CMF, session cluster) tolerate `hugoboss.com/confluent-enabled=true`, the taint of the Confluent nodes | [control-plane.md](control-plane.md#node-taint) |
| Prerequisites | cert-manager, storage class `local-path` (both installed by `local/minikube.sh up`) | [local-cluster.md](local-cluster.md) |

## Keeping it in sync

The diagram must match `control-plane/`, `sql-shared/` and `local/` at all times. Update `architecture.svg` in the same change whenever any of these change: components or their kinds, namespaces, enabled components per environment, cluster/profile settings, resource sizes shown, operator or image versions shown, ports, or how components connect.
