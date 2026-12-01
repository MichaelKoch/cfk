# minikube setup

Everything runs in the **default minikube cluster** (profile and context `minikube`), set up by [local/minikube.sh](../local/minikube.sh):

```
minikube (6 CPU / 16 GiB)
├── confluent-control-plane   Flink operator + CMF (+ compile worker) + CFK   control-plane/*.yaml
└── confluent-sql-shared      CMF Environment + SHARED pool (CFK resources)   helm/
external: Confluent Cloud (helm/secrets.yaml), Azure Blob (azure-storage.txt)
```

## Prerequisites

`local/minikube.sh check` verifies them.

| Dependency | Tested | Notes |
|---|---|---|
| Docker Engine | 29.4 (WSL 2) | `docker info` without sudo |
| minikube, kubectl, Helm 3 | v1.39.0, v1.36, v3.20 | `deploy` adds the Helm repo `confluentinc` |
| `jq`, `curl`, `python3` | 1.7, 8, 3.8+ | `python3` for `merge-jars.py` |
| Host | 16 CPUs / 32 GiB, 20 GB disk | at least the node: 6 CPUs / 16 GiB |
| Network | | Docker Hub, `packages.confluent.io`, GitHub, Maven Central; Confluent Cloud (9092, 443), Azure Blob from CMF and the Flink pods |
| Optional | | `helm/secrets.yaml` (Confluent Cloud keys), `azure-storage.txt` (Azure connection string) |

## Commands

```bash
local/minikube.sh check | up | deploy | test | all | status | use | stop | delete
```

| Command | Does |
|---|---|
| `up` | Creates or starts minikube (docker, containerd, Kubernetes v1.37.0, 6 CPU / 16 GiB, no swap), `local-path` storage, cert-manager v1.21.2 |
| `deploy` | Flink operator, CMF, CFK ([control-plane.md](control-plane.md)), chart ([helm-chart.md](helm-chart.md)); waits for CFK sync and pool `RUNNING`; uploads missing artifacts ([artifacts.md](artifacts.md)). Idempotent |
| `test` | [tests/cmf-rest-e2e](sql-gateway.md#end-to-end-test) |
| `all` | `up` + `deploy` + `test` |
| `delete` | Statements; tables, views and artifacts of `_env_<env>` (CMF refuses to delete a non-empty environment); chart resources (children first); CFK, CMF, operator, both namespaces; minikube stays |

## Node

- `up` sets the container's real limits (`docker update --cpus 6 --memory 16g --memory-swap 16g`; minikube's docker driver skips them on cgroup v2) and installs `node-size.service`, so kubelet reports 6 CPU / 16 GiB instead of the host. Allocatable: 5.5 CPU / 15 GiB (`system-reserved` 0.5 CPU / 1 GiB).
- An existing cluster is used as is; `delete` never removes it. Scripts pin `--context minikube`.
- At rest about 4.4 CPU / 8.6 GiB requested (node total incl. system pods 4.85 of 5.5 CPU): control plane 0.4 / 2.6 GiB, compile worker 0.5 / 3 GiB, JobManager 2 / 1 GiB, one TaskManager 1.5 / 2 GiB. A second TaskManager (1.5 CPU) does **not** fit: more than 6 parallel slots wait. JobManager 1 CPU would leave room for it.
- NodePort 30080 works on the node IP with native Docker (Linux, WSL 2); with Docker Desktop use `kubectl port-forward`.
