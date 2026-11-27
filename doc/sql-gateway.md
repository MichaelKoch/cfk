# Shared SQL gateway (CMF REST)

The shared SQL gateway is **CMF's REST API** in front of one long-running Flink 2.3 session cluster, with tables in **Confluent Cloud** (Kafka + Schema Registry). It is defined by CMF resources in [sql-shared/](../sql-shared), applied by `local/minikube.sh deploy` to the CMF REST API (YAML bodies, created or updated):

| File | CMF resource | REST | Content |
|---|---|---|---|
| [environment.yaml](../sql-shared/environment.yaml) | Environment `confluent-sql-shared` | `POST /environments` (creates or updates) | Flink pods run in namespace `confluent-sql-shared` |
| `secrets.yaml` (git-ignored) | Secrets `cc-kafka`, `cc-schema-registry` | `/secrets` | Confluent Cloud API keys ([below](#confluent-cloud-credentials)) |
| [secret-mappings.yaml](../sql-shared/secret-mappings.yaml) | EnvironmentSecretMappings `cc-kafka`, `cc-schema-registry` | `…/environments/confluent-sql-shared/secret-mappings` | Connect the `connectionSecretId`s to the CMF Secrets |
| [kafka-catalog.yaml](../sql-shared/kafka-catalog.yaml) | KafkaCatalog `cloud` | `/catalogs/kafka` | Confluent Cloud Schema Registry URL |
| [kafka-database.yaml](../sql-shared/kafka-database.yaml) | KafkaDatabase `kafka` in `cloud` | `/catalogs/kafka/cloud/databases` | Confluent Cloud Kafka cluster (bootstrap :9092), `ddlEnvironments: [confluent-sql-shared]` |
| [compute-pool.yaml](../sql-shared/compute-pool.yaml) | `ComputePool` `shared`, `type: SHARED`, `state: RUNNING` | `POST …/compute-pools`, `PUT …/compute-pools/shared` | Session cluster (`FlinkDeployment shared`), Flink 2.3 (`v2_3`), `cp-flink-sql:2.3-cmf2.5-cp2`; JobManager 0.5 CPU / 1024m, TaskManagers 1 CPU / 2048m with 4 slots, started on demand; `podTemplate` tolerates the node taint `hugoboss.com/confluent-enabled=true` ([control-plane.md](control-plane.md#node-taint)) |

```
client ──REST :30080──▶ CMF ──compile (compiler-2-3 container)──▶ job on FlinkDeployment "shared" (session) ──▶ TaskManagers
```

- **SHARED vs DEDICATED:** a SHARED pool runs all statements as jobs on one session cluster (fast start, shared resources); DEDICATED would start a JobManager and TaskManager per statement.
- **Phase:** CMF accepts statements on a SHARED pool only in phase `RUNNING` (HTTP 409 otherwise). After creation the pool stays `PENDING` for about a minute; `deploy` waits for `RUNNING`. `state: SUSPENDED` stops the session cluster.
- **Catalogs:** `cloud`.`kafka` holds the stored tables: each table is a topic in Confluent Cloud plus its Schema Registry subjects (`CREATE TABLE` creates both, `DROP TABLE` deletes both). The environment catalog `_env_confluent-sql-shared`, database `default`, holds tables with the built-in connectors CMF's compiler ships (`datagen`, `faker`, `print`, `blackhole`), views, UDFs and models. CMF has no `filesystem` connector, so rows can only be stored in Kafka.
- **Checkpoints:** the pool sets no `execution.checkpointing.interval`; there is no durable checkpoint storage. A streaming statement that needs checkpoints sets it in its own properties.

## Confluent Cloud credentials

The credentials are two CMF Secrets in **`sql-shared/secrets.yaml`** (git-ignored, mode 600; format: [secrets.example.yaml](../sql-shared/secrets.example.yaml)). `deploy` applies them to `/cmf/api/v1/secrets` before the secret mappings; they only live in CMF afterwards (GETs never return their data).

| CMF Secret | Data |
|---|---|
| `cc-kafka` | `security.protocol: SASL_SSL`, `sasl.mechanism: PLAIN`, `sasl.jaas.config` (PlainLoginModule with the Kafka API key and secret) |
| `cc-schema-registry` | `basic.auth.credentials.source: USER_INFO`, `basic.auth.user.info: <key>:<secret>` |

The endpoints are not secret and sit in `kafka-catalog.yaml` (Schema Registry URL) and `kafka-database.yaml` (bootstrap = host of the cluster endpoint, port 9092). Without `secrets.yaml`, `deploy` skips the Kafka catalog. Rotating a key: edit `secrets.yaml`, rerun `deploy`. The keys need: topics create/delete/read/write and `_confluent_sr_catalog` write on the cluster; subjects read/create/delete in Schema Registry.

## Use

Web UI and REST API: `http://<node-ip>:30080/` and `/cmf/api/v1` (`minikube ip`), or `kubectl -n confluent-control-plane port-forward svc/cmf-service 8080:80`.

```bash
B=http://$(minikube ip):30080/cmf/api/v1/environments/confluent-sql-shared/statements
# st <name> <catalog> <database> <mode> <sql>: submit on pool "shared"
st() { jq -n --arg n "$1" --arg c "$2" --arg d "$3" --arg m "$4" --arg s "$5" '{apiVersion:"cmf.confluent.io/v1",kind:"Statement",
  metadata:{name:$n},spec:{computePoolName:"shared",flinkConfiguration:{"execution.runtime-mode":$m},
  properties:{"sql.current-catalog":$c,"sql.current-database":$d},statement:$s}}' |
  curl -s -X POST $B -H 'Content-Type: application/json' -d @- | jq .status; }
E=_env_confluent-sql-shared   # environment catalog (datagen source)
st src  $E default STREAMING "CREATE TABLE src (id INT) WITH ('connector' = 'datagen', 'number-of-rows' = '200', 'fields.id.kind' = 'sequence', 'fields.id.start' = '1', 'fields.id.end' = '200')"
st crt  cloud kafka STREAMING "CREATE TABLE demo (id INT, name STRING) DISTRIBUTED INTO 1 BUCKETS WITH ('value.format' = 'avro-registry')"
st ins  cloud kafka BATCH "INSERT INTO demo SELECT id, CONCAT('row-', CAST(id AS STRING)) FROM \`$E\`.\`default\`.src"
st sel  cloud kafka BATCH "SELECT * FROM demo /*+ OPTIONS('scan.startup.mode' = 'earliest-offset', 'scan.bounded.mode' = 'latest-offset') */"
curl -s $B/sel | jq .status.phase        # RUNNING, COMPLETED, FAILED (.status.detail)
curl -s $B/sel/results | jq .results      # SELECT rows; SHOW/DDL rows are in the statement's .result
st drop cloud kafka STREAMING "DROP TABLE demo"   # deletes the topic and its subjects
curl -X DELETE $B/sel                     # delete statements when done
```

- Run `INSERT` into Kafka tables in `BATCH` mode: the pool has no checkpointing, and in streaming mode the Kafka sink only commits on checkpoints.
- Read Kafka tables bounded (`scan.bounded.mode = latest-offset`) in `BATCH` mode to get a finished result; a streaming `SELECT` keeps running until it is deleted.

`local/minikube.sh status` lists environments, pools and statements. An environment can't be deleted while `default` holds tables; `local/minikube.sh delete` removes CMF with its database instead.

## Flink 2.3 notes

- Image tags name the CMF line: `<flink>-cmf<cmf>-cp<n>`; pools run Java 17. Flink 2.3 adds process table functions, batch statements, models (`CREATE MODEL`, `ML_PREDICT`) and built-ins such as `BTRIM`.
- CMF compiles each statement in the compiler of the pool's Flink line; only `"2.3"` is configured ([control-plane.md](control-plane.md)).
- CMF 2.5 rejects `execution.runtime-mode: AUTOMATIC`, numeric enums (`flinkVersion: 2`) and keys it sets itself (`pipeline.jars`, `user.artifacts.*`, …) with HTTP 400. Confluent CLI 4.82.0+ for the interactive SQL shell.

## End-to-end test

```bash
local/minikube.sh test   # or: CMF_URL=http://$(minikube ip):30080 tests/cmf-rest-e2e/run.sh (no CMF_URL: port-forward)
```

Only the CMF REST API:

1. Pool `shared` is `SHARED`; wait for `RUNNING`.
2. `CREATE TABLE` in `_env_confluent-sql-shared` (datagen, sequence 1..3).
3. `SELECT` with `BTRIM` as a job on the session cluster; expects `ALPHA/BETA/GAMMA`.
4. With the `cloud` catalog, i.e. `secrets.yaml` present (skip: `CLOUD=0`): `CREATE TABLE cmf_e2e_cloud` in Confluent Cloud → batch `INSERT` of the 3 rows → bounded batch `SELECT`, same expectation → `DROP TABLE` (topic and subjects deleted).

Prints `PASS`, removes its statements and tables (`KEEP=1` keeps them).
