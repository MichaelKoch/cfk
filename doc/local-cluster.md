# minikube setup

Everything runs in the **default minikube cluster** (profile and context `minikube`), set up by [local/minikube.sh](../local/minikube.sh):

```
minikube (6 CPU / 16 GiB)
├── confluent-control-plane   CP Flink Kubernetes Operator + CMF (upstream charts)   control-plane/*.yaml
└── confluent-sql-shared      shared SQL gateway: CMF Environment + SHARED pool       sql-shared/*.yaml (CMF REST)
```

## Node

| Setting | Value |
|---|---|
| Profile / context | `minikube`; the script and tests pin it with `--context`, the current context is not changed (`use` switches it) |
| Existing cluster | used as is (`up` starts it if stopped); `delete` removes only this repo's releases and namespaces, never the cluster |
| New cluster | docker / containerd / Kubernetes v1.37.0 (`K8S_VERSION`), 1 node, container **6 CPU / 16 GiB** (`CPUS`, `MEMORY_MB`), no swap |
| Container limits | minikube v1.39's docker driver drops `--cpus` on cgroup v2 hosts (WSL 2) and allows 2× memory as swap, so `up` runs `docker update --cpus 6 --cpuset-cpus 0-5 --memory 16g --memory-swap 16g` |
| Reported size | kubelet reads capacity from `/sys/devices/system/cpu/online` and `MemTotal` in `/proc/meminfo`, which show the host in a container. `up` installs `node-size.service` in the node: before kubelet starts it bind-mounts container-sized copies. Capacity **6 CPU / 16 GiB**, allocatable **5.5 CPU / 15 GiB** (kubelet `system-reserved` 0.5 CPU / 1 GiB). Survives `minikube stop`/`start`; pods keep their own `/proc` and `/sys` |
| Check | `check` and `up` print container limits, capacity and allocatable (`node:` line); they fail if allocatable exceeds the container and warn on host-sized capacity or swap |
| Storage / cert-manager | `local-path` (addon `storage-provisioner-rancher`), cert-manager v1.21.2 (Flink operator webhook) |

## Prerequisites

`local/minikube.sh check` verifies these (`up` and `all` run it first).

| Dependency | Tested | Needed for |
|---|---|---|
| [Docker Engine](https://docs.docker.com/engine/install/) | 29.4 (native in WSL 2 Debian) | minikube docker driver; `docker info` without sudo |
| [minikube](https://minikube.sigs.k8s.io/docs/start/) | v1.39.0 | the cluster (Kubernetes v1.37) |
| [kubectl](https://kubernetes.io/docs/tasks/tools/) | v1.36 | everything |
| [Helm](https://helm.sh/docs/intro/install/) 3 | v3.20 | charts; `deploy` adds the repo `confluentinc` (`https://packages.confluent.io/helm`) if missing |
| Confluent Cloud API keys | | Kafka cluster and Schema Registry keys in `sql-shared/secrets.yaml` (git-ignored, format `secrets.example.yaml`); without it no Kafka catalog |
| `jq`, `curl` | jq 1.7, curl 8 | script and tests |
| Host (Docker/WSL VM) | 16 CPUs / 32 GiB | at least the node: 6 CPUs / 16 GiB |
| Disk | | 20 GB free under the Docker root (images about 5 GB in the node) |
| Network | | Docker Hub, `packages.confluent.io`, GitHub (cert-manager manifest); Confluent Cloud (Kafka 9092, Schema Registry 443) from CMF and the Flink pods |

## Use

```bash
local/minikube.sh check                  # prerequisites and node size
local/minikube.sh all                    # up + deploy + test
local/minikube.sh up | deploy | test     # single steps
local/minikube.sh status                 # pods, CMF environments, pools, statements; web UI http://<node-ip>:30080/
local/minikube.sh use | stop | delete    # kubectl context | stop minikube | remove everything but minikube
```

- `up`: creates or starts minikube, `local-path` storage, cert-manager.
- `deploy`: namespaces, operator and CMF ([control-plane.md](control-plane.md)), then the CMF resources of the [shared SQL gateway](sql-gateway.md) incl. the Confluent Cloud secrets, catalog and database; waits until the pool is `RUNNING`. Idempotent: rerun after changing a values file or a CMF resource.
- `test`: [tests/cmf-rest-e2e](sql-gateway.md#end-to-end-test).
- `delete`: statements and pool through CMF, then CMF and the operator, then both namespaces (incl. the CMF database). minikube, cert-manager and the CRDs stay.

## Resources

At rest the control plane requests about 0.3 CPU / 2.3 GiB (CMF with its 1 GiB Flink 2.3 compiler, Flink operator) and the shared pool's JobManager 0.5 CPU / 1 GiB. While jobs run, the session cluster adds TaskManagers (1 CPU / 2 GiB, 4 slots each). NodePorts on the node IP work from Linux and WSL 2 with native Docker; with Docker Desktop use `kubectl port-forward`.
