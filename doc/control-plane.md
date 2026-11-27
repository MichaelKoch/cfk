# Control plane

Namespace `confluent-control-plane`: the CP Flink Kubernetes Operator and Confluent Manager for Apache Flink (CMF), installed by `local/minikube.sh deploy` from Confluent's own Helm charts (repo `confluentinc`, `https://packages.confluent.io/helm`). No custom chart; the values files are in [control-plane/](../control-plane).

| Release | Chart (version pinned in `local/minikube.sh`) | Values | Notes |
|---|---|---|---|
| `cp-flink-kubernetes-operator` | `confluentinc/flink-kubernetes-operator` 1.161.2 (1.16.1-cp2) | [flink-kubernetes-operator.yaml](../control-plane/flink-kubernetes-operator.yaml) | Watches only `confluent-sql-shared`, creates the `flink` service account there; admission webhook (cert-manager); 1.16.1-cp1+ needed for Flink 2.3 |
| `cmf` | `confluentinc/confluent-manager-for-apache-flink` 2.5.1 | [cmf.yaml](../control-plane/cmf.yaml) | REST API and web UI at `cmf-service:80`; trial license, SQLite on a PVC, no auth |
| – | plain manifest | [cmf-nodeport.yaml](../control-plane/cmf-nodeport.yaml) | Service `cmf-service-np`: NodePort **30080** → CMF |

CMF settings (`cmf.yaml`):

| Value | Setting | Why |
|---|---|---|
| `watchNamespaces` | `[confluent-sql-shared]` | One Role per namespace instead of a ClusterRole |
| `cmf.sql.environmentCatalog.enabled` | `true` | Catalog `_env_<environment>` (database `default`) per environment; statements need a catalog and there is no Kafka |
| `cmf.statementService.sharedCompilers` | only `"2.3"` (port 8096), 1Gi, `-Xmx768m` | SQL compiler container in the CMF pod for the pool's Flink line; the default list also has 1.19 (2Gi each) |
| `cmf.telemetry.enabled` | `false` | CMF 2.5 reports usage daily by default |
| `resources`, `persistence.dataVolumeCapacity` | 100m / 768Mi (limit 1Gi), 1Gi | Small local footprint |
| `tolerations` | `hugoboss.com/confluent-enabled=true` | See [Node taint](#node-taint) |

## Node taint

The Kubernetes admins taint the nodes for Confluent with `hugoboss.com/confluent-enabled=true`. Every pod of this setup tolerates it (key, `operator: Equal`, value `"true"`, no effect, so any effect of the taint is tolerated):

| Pods | Where |
|---|---|
| Flink operator (+ webhook) | `operatorPod.tolerations` in [flink-kubernetes-operator.yaml](../control-plane/flink-kubernetes-operator.yaml) |
| CMF (+ compiler container) | `tolerations` in [cmf.yaml](../control-plane/cmf.yaml) |
| Session cluster JobManager and TaskManagers | `spec.clusterSpec.podTemplate.spec.tolerations` in [compute-pool.yaml](../sql-shared/compute-pool.yaml) |

A toleration only allows these nodes; it does not pin pods to them. If the admins also label the nodes, add a matching `nodeSelector` in the same three places. Tested on minikube with `kubectl taint node minikube hugoboss.com/confluent-enabled=true:NoSchedule`: all pods rescheduled and the e2e test passed; remove it again with `kubectl taint node minikube hugoboss.com/confluent-enabled=true:NoSchedule-` (it would block cert-manager and the minikube addons, which don't tolerate it).

## Notes

- Order: namespaces → operator → CMF → CMF resources ([sql-gateway.md](sql-gateway.md)). The operator needs `confluent-sql-shared` to exist (it creates Roles and the `flink` service account there).
- Remove in reverse (`local/minikube.sh delete`): statements and pools through CMF first, so CMF deletes their Flink deployments; then CMF and the operator. The namespaces are deleted explicitly; that also deletes the CMF database PVC.
- `helm upgrade` does not update CRDs: when moving to a newer operator chart, apply its CRDs first.
- `helm upgrade` restarts CMF only when its pod spec, configuration or service account change.
