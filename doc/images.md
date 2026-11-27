# Container images

All images used by the setup, with versions and where each version is set.

## Control plane (namespace `confluent-control-plane`)

Image tags are the defaults of Confluent's charts; the chart versions are pinned in [local/minikube.sh](../local/minikube.sh).

| Image | Version | Component | Set by |
|---|---|---|---|
| `confluentinc/cp-flink-kubernetes-operator` | 1.16.1-cp2 | CP Flink Kubernetes Operator (1.16.1-cp1+ needed for Flink 2.3) | chart `flink-kubernetes-operator` 1.161.2 (`FLINK_OPERATOR_CHART`) |
| `confluentinc/cp-cmf` | 2.5.1 | Confluent Manager for Apache Flink; the same image runs the Flink 2.3 SQL compiler container `compiler-2-3-cmf2-5` in the CMF pod | chart `confluent-manager-for-apache-flink` 2.5.1 (`CMF_CHART`) |

## Shared SQL gateway (namespace `confluent-sql-shared`)

| Image | Version | Component | Set by |
|---|---|---|---|
| `confluentinc/cp-flink-sql` | 2.3-cmf2.5-cp2 (Flink 2.3) | Session cluster of the SHARED pool `shared` (JobManager, TaskManagers) | [sql-shared/compute-pool.yaml](../sql-shared/compute-pool.yaml) `spec.clusterSpec.image` |

## Cluster (installed by `local/minikube.sh up`)

| Image | Version | Component | Set by |
|---|---|---|---|
| `gcr.io/k8s-minikube/kicbase` | v0.0.51 | minikube node container (Docker host) | minikube version (v1.39.0) |
| `registry.k8s.io/kube-apiserver`, `-controller-manager`, `-scheduler`, `-proxy` | v1.37.0 | Kubernetes control plane | `K8S_VERSION` |
| `registry.k8s.io/etcd` | 3.7.0-0 | etcd | minikube for v1.37.0 |
| `registry.k8s.io/coredns/coredns` | v1.14.6 | DNS | minikube for v1.37.0 |
| `docker.io/kindest/kindnetd` | v20260820-69b56db7 | CNI | minikube |
| `gcr.io/k8s-minikube/storage-provisioner` | v5 | minikube default storage provisioner | minikube |
| `docker.io/rancher/local-path-provisioner` | v0.0.22 | Storage class `local-path` (addon `storage-provisioner-rancher`) | minikube |
| `quay.io/jetstack/cert-manager-controller`, `-cainjector`, `-webhook` | v1.21.2 | cert-manager (Flink operator webhook certificate) | `CERT_MANAGER_VERSION` |

## Check

```bash
kubectl --context minikube get pods -A -o json \
  | jq -r '.items[].spec | (.initContainers // [])[].image, .containers[].image' | sort -u
```

When changing a version, update this file in the same change (and [architecture.svg](architecture.svg) where versions are shown).
