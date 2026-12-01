# Helm chart `sql-shared`

[helm/](../helm) defines the CMF resources as **CFK custom resources**; CFK creates, updates and deletes them in CMF and reports the result in their status. `local/minikube.sh deploy` installs it; elsewhere:

```bash
helm upgrade --install sql-shared helm -n confluent-sql-shared -f helm/secrets.yaml
```

Needs CFK 3.3.0+ with `enableCMFDay2Ops` and `enableFlinkSQL` watching the namespace ([README](../README.md#requirement-cfk-flink-and-cmf-day-2-operations)), CMF 2.3.0+ (2.4+ for artifacts).

| Resource | Name | CMF resource |
|---|---|---|
| `CMFRestClass` | `cmf` | – (CFK's CMF endpoint; `helm.sh/resource-policy: keep`) |
| `FlinkEnvironment` | `catalog` | Environment |
| `FlinkComputePool` | `shared` | ComputePool (SHARED, Flink 2.3) |
| `Secret` + `FlinkSecret`, `FlinkEnvironmentSecretMapping` | `cc-kafka`, `cc-schema-registry` | Secrets and their mappings |
| `FlinkKafkaCatalog`, `FlinkKafkaDatabase` | `cloud`, `kafka` | Confluent Cloud catalog and database |

## Values

| Value | Notes |
|---|---|
| `environment.name` | `catalog` → catalog `_env_catalog` (prefix fixed by CMF). Renaming means a new environment: `delete`, then `deploy` |
| `computePool.*` | `state: SUSPENDED` stops the session cluster; `flinkConfiguration`; `prewarm.taskManagers` (default 1) sets `slotmanager.number-of-slots.min`; `podTemplate` merged with `tolerations` / `nodeSelector` |
| `computePool.libJars`, `.downloadImage` | JARs added to the pool's `/opt/flink/lib` by init containers (default `flink-connector-files` 2.3.0) |
| `artifactStore.host` / `.accountKey` | Pool key for CMF's artifact store (Azurite, `wasb://`); key filled by `deploy` from the Secret `cmf-artifact-store` ([artifacts.md](artifacts.md#artifact-store)) |
| `azureStorage.accountName` / `.accountKey` | Pool key for `abfs://` (filesystem tables); filled by `deploy` from `azure-storage.txt` |
| `confluentCloud.*` | `enabled`; endpoints; `apiKey` / `apiSecret` from `helm/secrets.yaml` or `existingSecret` |
| `cmfRestClass.*`, `tolerations`, `nodeSelector` | CMF endpoint (optional mTLS); node taint ([control-plane.md](control-plane.md#node-taint)) |

## Notes

- **Status:** `CMFSYNC.STATUS Created` = in CMF; errors in `CMFSYNC.ERRORMESSAGE`. CFK reverts changes made directly in CMF and takes over existing resources of the same name.
- **Changes:** edit values, rerun `deploy`. A pool change restarts the session cluster; CMF refuses it while statements are `PENDING`/`RUNNING` (CFK retries; `kubectl annotate` the pool to retry now).
- **Uninstall** (as `local/minikube.sh delete`): statements first, then empty `_env_<env>` (drop views and tables, delete artifacts; needs the pool), then one kind at a time, children first: `flinkkafkadatabase` → `flinkkafkacatalog` → `flinkenvironmentsecretmapping` → `flinksecret` → `flinkcomputepool` → `flinkenvironment`, then `helm uninstall`, then the `CMFRestClass`. A plain `helm uninstall` can hang (CMF refuses parents with children) and leave CMF Secrets behind.
- **Scaling:** a full prewarmed TaskManager (6 slots) makes Flink start a second one (~30 s), released ~55 s after its jobs end.
- **Check:** `helm lint helm -f helm/secrets.example.yaml`.
