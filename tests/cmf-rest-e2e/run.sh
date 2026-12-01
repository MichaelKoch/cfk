#!/usr/bin/env bash
# Shared SQL gateway end-to-end test, only through the CMF REST API, on environment catalog (FLINK_ENV) and
# its SHARED compute pool (one Flink 2.3 session cluster for all statements):
# pool check -> DROP/CREATE TABLE in the environment catalog _env_<env> (datagen, bounded sequence 1..3) ->
# SELECT with BTRIM (a Flink 2.3 built-in) as a job on the session cluster -> rows from the results endpoint ->
# compare. If the Kafka catalog "cloud" (Confluent Cloud, helm/ chart) exists and CLOUD != 0:
# CREATE TABLE in cloud.kafka (topic + subject) -> batch INSERT of the 3 rows -> bounded batch SELECT -> compare ->
# DROP TABLE (deletes topic and subjects). If FS_PATH is set (e.g. abfs://<container>@<account>.dfs.core.windows.net/
# data/cmf_e2e_fs) and the environment has the connector artifact flink-connector-files.jar (doc/artifacts.md):
# per format (FS_FORMATS, default csv json parquet) a filesystem table in _env_<env> on FS_PATH/<format> -> batch
# INSERT OVERWRITE of the 3 rows -> batch SELECT -> compare -> DROP TABLE (the files stay; the next run overwrites them). Removes its statements and tables afterwards (KEEP=1 keeps them).
set -euo pipefail

FLINK_ENV=${FLINK_ENV:-catalog}
POOL=${POOL:-shared}
CMF_NS=${CMF_NS:-confluent-control-plane}
PORT=${PORT:-18080}
TABLE=cmf_e2e
CLOUD_TABLE=cmf_e2e_cloud
FS_TABLE=cmf_e2e_fs
CAT=_env_$FLINK_ENV DB=default MODE=STREAMING # catalog, database and runtime mode of the next statements
EXPECTED=$'1 ALPHA\n2 BETA\n3 GAMMA'

# CMF_URL (e.g. http://<node-ip>:30080), else a port-forward to cmf-service
if [[ -z ${CMF_URL:-} ]]; then
  kubectl ${CONTEXT:+--context "$CONTEXT"} -n "$CMF_NS" port-forward svc/cmf-service "$PORT:80" >/dev/null 2>&1 &
  PF=$!
  CMF_URL=http://localhost:$PORT
fi
ENV_URL=$CMF_URL/cmf/api/v1/environments/$FLINK_ENV
ST=$ENV_URL/statements
for _ in $(seq 30); do curl -sf "$ENV_URL" >/dev/null && break; sleep 1; done
echo "CMF: $CMF_URL, environment $FLINK_ENV, pool $POOL"

# sql <name> <statement>: submit on the pool, in the environment catalog; shows CMF's error on rejection
sql() {
  local out code
  out=$(jq -n --arg n "$1" --arg s "$2" --arg p "$POOL" --arg c "$CAT" --arg d "$DB" --arg m "$MODE" '{apiVersion: "cmf.confluent.io/v1",
    kind: "Statement", metadata: {name: $n}, spec: {computePoolName: $p, statement: $s,
    flinkConfiguration: {"execution.runtime-mode": $m}, properties: {"sql.current-catalog": $c, "sql.current-database": $d}}}' |
    curl -s -w '\n%{http_code}' -X POST "$ST" -H 'Content-Type: application/json' -d @-)
  code=${out##*$'\n'}
  [[ $code == 200 ]] || { echo "FAIL: POST $1 -> HTTP $code: $(head -c 500 <<<"${out%$'\n'*}")"; exit 1; }
}
# wait_phase <name> <phase>: poll until reached; FAILED aborts
wait_phase() {
  local s=""
  for _ in $(seq 150); do
    s=$(curl -sf "$ST/$1" | jq -r '"\(.status.phase) \(.status.detail)"' || true)
    case $s in
      "$2"*) echo "ok: $1 $s"; return ;;
      FAILED*) echo "FAIL: $1 $s"; exit 1 ;;
    esac
    sleep 2
  done
  echo "FAIL: $1 did not reach $2 ($s)"; exit 1
}
delete() { curl -s -o /dev/null -X DELETE "$ST/$1" || true; }
# drop_table <table> <catalog> <database>
drop_table() {
  delete cmf-e2e-drop
  CAT=$2 DB=$3 MODE=STREAMING sql cmf-e2e-drop "DROP TABLE IF EXISTS \`$1\`" && wait_phase cmf-e2e-drop COMPLETED >/dev/null
  delete cmf-e2e-drop
}
# fetch <statement>: result rows, one "f1 f2" line per row, sorted
fetch() { curl -sf "$ST/$1/results" | jq -r '.results.data[]? | .row | map(tostring) | join(" ")' | sort; }
cleanup() {
  if [[ -z ${KEEP:-} ]]; then
    for f in ${FS_FORMATS:-csv json parquet}; do for s in select insert create; do delete "cmf-e2e-fs-$f-$s"; done; done
    for s in cmf-e2e-cloud-select cmf-e2e-cloud-insert cmf-e2e-cloud-create cmf-e2e-select cmf-e2e-create; do delete "$s"; done
    if [[ ${fs:-0} == 1 ]]; then for f in ${FS_FORMATS:-csv json parquet}; do drop_table "${FS_TABLE}_$f" "_env_$FLINK_ENV" default || true; done; fi
    [[ ${cloud:-0} == 0 ]] || drop_table "$CLOUD_TABLE" cloud kafka || true
    drop_table "$TABLE" "_env_$FLINK_ENV" default || true
  fi
  [[ -z ${PF:-} ]] || kill "$PF" 2>/dev/null || true
}
trap cleanup EXIT

echo "--- 1/5 shared compute pool"
pool=$(curl -sf "$ENV_URL/compute-pools/$POOL") || { echo "FAIL: no compute pool $POOL in environment $FLINK_ENV"; exit 1; }
jq -r '"ok: pool \(.metadata.name), \(.spec.type), \(.spec.clusterSpec.flinkVersion), \(.spec.clusterSpec.image), phase \(.status.phase)"' <<<"$pool"
[[ $(jq -r .spec.type <<<"$pool") == SHARED ]] || { echo "FAIL: pool $POOL is not SHARED"; exit 1; }
# CMF deploys statements on a SHARED pool only in phase RUNNING (session cluster up and registered)
for _ in $(seq 150); do
  phase=$(curl -sf "$ENV_URL/compute-pools/$POOL" | jq -r .status.phase || true)
  [[ $phase == RUNNING ]] && break
  sleep 2
done
[[ $phase == RUNNING ]] || { echo "FAIL: pool $POOL not RUNNING after 5 min (phase $phase)"; exit 1; }
echo "ok: pool $POOL RUNNING"

echo "--- 2/5 table in the environment catalog _env_$FLINK_ENV (datagen)"
delete cmf-e2e-select; delete cmf-e2e-create
drop_table "$TABLE" "_env_$FLINK_ENV" default
sql cmf-e2e-create "CREATE TABLE $TABLE (id INT) WITH ('connector' = 'datagen', 'number-of-rows' = '3',
  'fields.id.kind' = 'sequence', 'fields.id.start' = '1', 'fields.id.end' = '3')"
wait_phase cmf-e2e-create COMPLETED

echo "--- 3/5 SELECT as a job on the shared session cluster (first job starts a TaskManager)"
sql cmf-e2e-select "SELECT id, UPPER(BTRIM(CONCAT('  ', CASE id WHEN 1 THEN 'alpha' WHEN 2 THEN 'beta' ELSE 'gamma' END, '  '))) AS msg FROM $TABLE"
wait_phase cmf-e2e-select COMPLETED
actual=$(fetch cmf-e2e-select)
echo "$actual"
[[ "$actual" == "$EXPECTED" ]] || { echo "FAIL: expected"; echo "$EXPECTED"; exit 1; }

echo "--- 4/5 Confluent Cloud: table in cloud.kafka (topic + subject), INSERT, SELECT, DROP"
if [[ ${CLOUD:-1} == 0 ]] || ! curl -sf -o /dev/null "$CMF_URL/cmf/api/v1/catalogs/kafka/cloud"; then
  echo "skip: no Kafka catalog cloud (Confluent Cloud key files missing) or CLOUD=0"
else
  cloud=1
  for s in cmf-e2e-cloud-select cmf-e2e-cloud-insert cmf-e2e-cloud-create; do delete "$s"; done
  drop_table "$CLOUD_TABLE" cloud kafka
  CAT=cloud DB=kafka sql cmf-e2e-cloud-create "CREATE TABLE $CLOUD_TABLE (id INT, msg STRING) DISTRIBUTED INTO 1 BUCKETS WITH ('value.format' = 'avro-registry')"
  wait_phase cmf-e2e-cloud-create COMPLETED
  CAT=cloud DB=kafka MODE=BATCH sql cmf-e2e-cloud-insert "INSERT INTO $CLOUD_TABLE SELECT id, CASE id WHEN 1 THEN 'ALPHA' WHEN 2 THEN 'BETA' ELSE 'GAMMA' END FROM \`_env_$FLINK_ENV\`.\`default\`.$TABLE"
  wait_phase cmf-e2e-cloud-insert COMPLETED
  CAT=cloud DB=kafka MODE=BATCH sql cmf-e2e-cloud-select "SELECT id, msg FROM $CLOUD_TABLE /*+ OPTIONS('scan.startup.mode' = 'earliest-offset', 'scan.bounded.mode' = 'latest-offset') */"
  wait_phase cmf-e2e-cloud-select COMPLETED
  actual=$(fetch cmf-e2e-cloud-select)
  echo "$actual"
  [[ "$actual" == "$EXPECTED" ]] || { echo "FAIL: expected"; echo "$EXPECTED"; exit 1; }
fi

echo "--- 5/5 filesystem tables in _env_$FLINK_ENV on ${FS_PATH:-FS_PATH}/<format>: INSERT OVERWRITE, SELECT, DROP"
if [[ -z ${FS_PATH:-} ]] || ! curl -sf -o /dev/null "$ENV_URL/artifacts/flink-connector-files.jar"; then
  echo "skip: FS_PATH not set or no connector artifact flink-connector-files.jar (doc/artifacts.md)"
else
  fs=1
  for f in ${FS_FORMATS:-csv json parquet}; do
    t=${FS_TABLE}_$f
    for s in select insert create; do delete "cmf-e2e-fs-$f-$s"; done
    drop_table "$t" "_env_$FLINK_ENV" default
    sql "cmf-e2e-fs-$f-create" "CREATE TABLE $t (id INT, msg STRING) WITH ('connector' = 'filesystem', 'path' = '$FS_PATH/$f', 'format' = '$f')"
    wait_phase "cmf-e2e-fs-$f-create" COMPLETED
    MODE=BATCH sql "cmf-e2e-fs-$f-insert" "INSERT OVERWRITE $t SELECT id, CASE id WHEN 1 THEN 'ALPHA' WHEN 2 THEN 'BETA' ELSE 'GAMMA' END FROM $TABLE"
    wait_phase "cmf-e2e-fs-$f-insert" COMPLETED
    MODE=BATCH sql "cmf-e2e-fs-$f-select" "SELECT id, msg FROM $t"
    wait_phase "cmf-e2e-fs-$f-select" COMPLETED
    actual=$(fetch "cmf-e2e-fs-$f-select")
    [[ "$actual" == "$EXPECTED" ]] || { echo "FAIL: $f: expected"; echo "$EXPECTED"; echo "got"; echo "$actual"; exit 1; }
    echo "ok: $f: $(tr '\n' ',' <<<"$actual")"
  done
fi

echo "PASS: shared SQL gateway (CMF REST) e2e"
