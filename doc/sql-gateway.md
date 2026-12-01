# SQL on CMF

CMF's REST API in front of one Flink 2.3 session cluster. The [helm/](../helm) chart defines the CMF resources as CFK custom resources ([helm-chart.md](helm-chart.md)):

| CMF resource | Name | Content |
|---|---|---|
| Environment | `catalog` | Flink pods in `confluent-sql-shared`; environment catalog `_env_catalog`, database `default` |
| ComputePool | `shared` | `SHARED`, `RUNNING`, Flink 2.3, `cp-flink-sql:2.3-cmf2.5-cp2`; JobManager 2 CPU / 1 GiB, TaskManagers 1.5 CPU / 2 GiB with 6 slots, one prewarmed, more on demand |
| KafkaCatalog / KafkaDatabase | `cloud` / `kafka` | Confluent Cloud Schema Registry / Kafka cluster |
| Secrets + mappings | `cc-kafka`, `cc-schema-registry` | Confluent Cloud API keys |

```
client ──REST :30080──▶ CMF ──compile──▶ job on session cluster "shared" ──▶ TaskManagers
```

## Catalogs

| Catalog | Tables |
|---|---|
| `cloud`.`kafka` | One per Confluent Cloud topic + Schema Registry subjects; `CREATE TABLE` / `DROP TABLE` create / delete both |
| `_env_catalog`.`default` | Built-in connectors `kafka`, `upsert-kafka`, `datagen`, `faker`, `print`, `blackhole`; views, UDFs, models. Customer code via artifacts: `filesystem` (`csv`, `json`, `parquet` on Azure), `jdbc` (Postgres) ([artifacts.md](artifacts.md)) |

## Confluent Cloud credentials

API keys in `helm/secrets.yaml` (git-ignored, format [secrets.example.yaml](../helm/secrets.example.yaml)) → Kubernetes Secrets → `FlinkSecret` → CMF Secrets `cc-kafka` (`SASL_SSL`, `PLAIN`, `sasl.jaas.config`) and `cc-schema-registry` (`USER_INFO`). Endpoints in [values.yaml](../helm/values.yaml). Without the file `deploy` sets `confluentCloud.enabled=false`. Key permissions: topics create/delete/read/write, `_confluent_sr_catalog` write; subjects read/create/delete.

## Use

```bash
B=http://$(minikube ip):30080/cmf/api/v1/environments/catalog/statements
# st <name> <catalog> <database> <mode> <sql>
st() { jq -n --arg n "$1" --arg c "$2" --arg d "$3" --arg m "$4" --arg s "$5" '{apiVersion:"cmf.confluent.io/v1",kind:"Statement",
  metadata:{name:$n},spec:{computePoolName:"shared",flinkConfiguration:{"execution.runtime-mode":$m},
  properties:{"sql.current-catalog":$c,"sql.current-database":$d},statement:$s}}' |
  curl -s -X POST $B -H 'Content-Type: application/json' -d @- | jq .status; }
st crt cloud kafka STREAMING "CREATE TABLE demo (id INT, name STRING) DISTRIBUTED INTO 1 BUCKETS WITH ('value.format' = 'avro-registry')"
st ins cloud kafka BATCH "INSERT INTO demo VALUES (1, 'a'), (2, 'b')"
st sel cloud kafka BATCH "SELECT * FROM demo /*+ OPTIONS('scan.startup.mode' = 'earliest-offset', 'scan.bounded.mode' = 'latest-offset') */"
curl -s $B/sel | jq .status.phase     # COMPLETED / FAILED (.status.detail)
curl -s $B/sel/results | jq .results   # rows
curl -X DELETE $B/sel                  # delete statements when done
```

- **BATCH for writes and finished reads:** the pool has no checkpointing; streaming Kafka and file sinks only commit on checkpoints. A streaming `SELECT` runs until deleted.
- **Pool phase:** CMF accepts statements only in `RUNNING` (HTTP 409 otherwise). A pool change restarts the session cluster; CMF refuses it while statements are `PENDING`/`RUNNING`.
- **CMF 2.5 rejects** `execution.runtime-mode: AUTOMATIC` and keys it sets itself (`pipeline.jars`, `user.artifacts.*`, …) with HTTP 400.

## End-to-end test

```bash
local/minikube.sh test   # or: CMF_URL=http://$(minikube ip):30080 tests/cmf-rest-e2e/run.sh
```

1. Pool `shared` is `SHARED` and `RUNNING`.
2. `datagen` table (1..3) in `_env_catalog`.
3. `SELECT` with `BTRIM` as a job → `ALPHA / BETA / GAMMA`.
4. With `cloud` (`CLOUD=0` skips): create, insert, read, drop a Kafka table.
5. With `FS_PATH` (set from `azure-storage.txt`): per format (`FS_FORMATS`, default `csv json parquet`) a filesystem table on Azure: `INSERT OVERWRITE`, `SELECT`, `DROP TABLE`.

Prints `PASS`; removes its statements and tables (`KEEP=1` keeps them).
