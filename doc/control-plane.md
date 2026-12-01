# Control plane

Namespace `confluent-control-plane`, Confluent's Helm charts (versions pinned in [local/minikube.sh](../local/minikube.sh)), values in [control-plane/](../control-plane):

| Release | Chart | Values | Notes |
|---|---|---|---|
| `cp-flink-kubernetes-operator` | `flink-kubernetes-operator` 1.161.2 (1.16.1-cp2) | [flink-kubernetes-operator.yaml](../control-plane/flink-kubernetes-operator.yaml) | Watches `confluent-sql-shared`; webhook via cert-manager; `reconcile.interval` 5 s (faster statement status) |
| `cmf` | `confluent-manager-for-apache-flink` 2.5.1 | [cmf.yaml](../control-plane/cmf.yaml) | REST API + web UI `cmf-service:80`, NodePort 30080 ([cmf-nodeport.yaml](../control-plane/cmf-nodeport.yaml)); trial license, SQLite on a PVC, no auth |
| `confluent-operator` | `confluent-for-kubernetes` 0.2038.24 (CFK 3.4.1) | [confluent-for-kubernetes.yaml](../control-plane/confluent-for-kubernetes.yaml) | Only the Flink/CMF controllers (`enableCMFDay2Ops`, `enableFlinkSQL`); syncs the chart's resources to CMF |

Plus [azurite.yaml](../control-plane/azurite.yaml) (plain manifest, no chart): Azurite 3.38.0 as CMF's artifact store, Service `cmfartifacts:80`, 2Gi PVC, 50m / 128Mi (limit 1 CPU / 512Mi), account key in Secret `cmf-artifact-store` ([artifacts.md](artifacts.md#artifact-store)).

## CMF settings

| Value | Setting |
|---|---|
| `cmf.sql.environmentCatalog.enabled` | `true`: catalog `_env_<environment>` |
| `cmf.sql.classAllowlist` | chart default + `org\.w3c\.dom\..*`, `org\.xml\.sax\..*` (Parquet reads, [artifacts.md](artifacts.md#cmf-251-workarounds)) |
| `cmf.statementService.sharedCompilers` | only Flink `2.3` (1 GiB, `-Xmx768m`) |
| `cmf.artifacts` | on: `wasb://cmf@cmfartifacts.confluent-control-plane.svc.cluster.local/artifacts` on Azurite ([artifacts.md](artifacts.md#artifact-store)) → compile worker `cmf-compile-worker` (3 GiB) |
| `extraEnv`, `initContainers`, `mountedVolumes` | `ARTIFACT_STORE_KEY` from Secret `cmf-artifact-store`; init container `azure-fs-plugin` → `/opt/cmf/extra-plugins` |
| `cmf.telemetry.enabled` | `false` |
| `resources`, `persistence` | 100m / 768Mi (limit 1Gi), 1Gi PVC |

## Node taint

Confluent nodes carry `hugoboss.com/confluent-enabled=true`. Every pod tolerates it (`operator: Equal`, value `"true"`, any effect): operator (`operatorPod.tolerations`), CMF and compile worker (`tolerations` in cmf.yaml), Azurite (azurite.yaml), CFK (`tolerations`), session cluster (`tolerations` in [helm/values.yaml](../helm/values.yaml) → pool pod template). A toleration does not pin pods; add `nodeSelector` in the same places if the nodes are labeled. Tested with the taint set on minikube.

## Notes

- Order: namespaces → operator → Azurite → CMF → CFK → chart; reverse on `delete` (namespace deletion removes CMF's database PVC and Azurite with its PVC and Secret).
- `helm upgrade` does not update the operator's CRDs; CFK manages its own.
- Query latency: CMF reports a statement's status only after the operator wrote the job state (`reconcile.interval`); first rows after ~15 s on a running TaskManager.
