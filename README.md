# cfk

Set up and operate Confluent Platform on Kubernetes using Confluent for Kubernetes (CFK).

## Goal

This repository sets up a shared Flink SQL gateway with Confluent Platform for Apache Flink on Kubernetes (minikube): the CP Flink Kubernetes Operator and Confluent Manager for Apache Flink (CMF), with SQL statements submitted through the CMF REST API.

It covers:

- **Setup:** deploying the CP Flink Kubernetes Operator and CMF, and a shared Flink SQL gateway (CMF Environment + SHARED compute pool).
- **Operations:** running and testing Flink SQL through the CMF REST API.

## Getting started

### Prerequisites

- Docker Engine, `minikube`, `kubectl`, Helm 3, `jq` and `curl`
- A Docker host with at least 6 CPUs, 16 GiB RAM and 20 GB free disk, plus internet access (Docker Hub, `packages.confluent.io`, GitHub)

Versions, install links and sizing: [doc/local-cluster.md#prerequisites](doc/local-cluster.md#prerequisites). `local/minikube.sh check` verifies them.

### Layout

Everything runs in the default minikube cluster (profile and context `minikube`, 6 CPU / 16 GiB):

| Namespace | Defined by | Content |
|---|---|---|
| `confluent-control-plane` | [control-plane/](control-plane) values for Confluent's Helm charts | CP Flink Kubernetes Operator, Confluent Manager for Apache Flink (CMF; REST and web UI on NodePort 30080) |
| `confluent-sql-shared` | [sql-shared/](sql-shared) CMF resources, applied via the CMF REST API | Shared SQL gateway: CMF Environment + SHARED compute pool = one Flink 2.3 session cluster for all SQL statements; Kafka catalog `cloud`.`kafka` on Confluent Cloud |

Confluent Cloud: the API keys for the Kafka cluster and Schema Registry go into `sql-shared/secrets.yaml` (git-ignored; copy `sql-shared/secrets.example.yaml`), the endpoints into `sql-shared/kafka-catalog.yaml` and `kafka-database.yaml`.

### Installation

```bash
local/minikube.sh check    # prerequisites
local/minikube.sh all      # minikube + control plane + shared SQL gateway + e2e test
local/minikube.sh use      # make minikube the current kubectl context
```

`all` is `up` (creates or starts minikube, `local-path` storage, cert-manager) + `deploy` + `test`; each step also runs alone. `delete` removes everything but minikube.

### Usage

```bash
local/minikube.sh status   # pods, CMF environments, pools, statements
# SQL: POST statements to http://<node-ip>:30080/cmf/api/v1/environments/confluent-sql-shared/statements
#      (pool "shared"; tables in catalog cloud, database kafka = Confluent Cloud), see doc/sql-gateway.md
```

Details: [architecture](doc/architecture.md), [minikube setup](doc/local-cluster.md), [control plane](doc/control-plane.md), [shared SQL gateway](doc/sql-gateway.md), [VS Code extension](doc/vscode-extension.md) ([CMF SQL API](doc/cmf-rest-sql-api.md)), [images and versions](doc/images.md).

## Development

See [AGENTS.md](AGENTS.md) for build, test, and lint commands and the coding conventions used in this repository.

## Contributing

<!-- How to propose changes, branch naming, review process. -->

## License

<!-- License information. -->
