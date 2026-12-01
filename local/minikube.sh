#!/usr/bin/env bash
# Shared Flink SQL gateway on the default minikube cluster (profile and context "minikube"):
#
#   confluent-control-plane   CP Flink Kubernetes Operator, CMF and CFK (Flink/CMF Day-2 controllers only),
#                             Confluent's upstream Helm charts (control-plane/*.yaml)
#   confluent-sql-shared      helm/ chart: CFK custom resources for the CMF Environment, SHARED ComputePool and the
#                             Confluent Cloud catalog; CFK syncs them to CMF. One Flink 2.3 session cluster; SQL
#                             statements go to the CMF REST API (NodePort 30080). CMF artifacts (in-cluster Azurite,
#                             control-plane/azurite.yaml) for JDBC (Postgres) tables and, with azure-storage.txt,
#                             filesystem (csv, json, parquet) tables on ADLS Gen2 in _env_<env>
#
# All kubectl/helm calls pin the minikube context; the current context is not changed.
#
#   local/minikube.sh check    verify prerequisites: tools, docker, host CPU/memory/disk, node size vs. container limits
#   local/minikube.sh up       check + create (8 CPU / 20 GiB) or start minikube, local-path storage, cert-manager
#   local/minikube.sh deploy   install/upgrade operator, Azurite, CMF, CFK and the helm/ chart, wait for the shared pool,
#                              upload the CMF connector/format artifacts
#   local/minikube.sh test     e2e test: SQL through the CMF REST API
#   local/minikube.sh all      up + deploy + test (fresh machine: this is the only command needed)
#   local/minikube.sh status   pods, CMF environments, pools and statements
#   local/minikube.sh use      make minikube the current kubectl context
#   local/minikube.sh resize   set the running node to CPUS / MEMORY_MB (default 8 CPU / 20 GiB); pods keep running
#   local/minikube.sh stop     stop minikube (keeps data)
#   local/minikube.sh delete   remove statements, uninstall the chart (CFK deletes the CMF resources), CFK, CMF and the
#                              operator, delete both namespaces; minikube stays
#
# Confluent Cloud API keys: helm/secrets.yaml (git-ignored, format helm/secrets.example.yaml); without it no Kafka catalog.
# Overrides (env), for creating or resizing minikube: CPUS, MEMORY_MB; for creating: K8S_VERSION. Prerequisites: doc/local-cluster.md#prerequisites
set -euo pipefail

PROFILE=minikube # default minikube cluster
CPUS=${CPUS:-8}
MEMORY_MB=${MEMORY_MB:-20480}
RESERVED_CPU_M=500       # kubelet system-reserved: kept back from pods for kubelet, containerd and the OS
RESERVED_MEMORY_MB=1024
K8S_VERSION=${K8S_VERSION:-v1.37.0}
CERT_MANAGER_VERSION=v1.21.2
CONTROL_PLANE_NS=confluent-control-plane
SQL_NS=confluent-sql-shared # namespace of the helm/ chart and the Flink pods (CMF environment: environment.name)
CONFLUENT_HELM_REPO=https://packages.confluent.io/helm
FLINK_OPERATOR_CHART=1.161.2 # confluentinc/flink-kubernetes-operator = CP Flink Kubernetes Operator 1.16.1-cp2
CMF_CHART=2.5.1              # confluentinc/confluent-manager-for-apache-flink = CMF 2.5.1
CFK_CHART=0.2038.24          # confluentinc/confluent-for-kubernetes = CFK 3.4.1 (Flink SQL resources: 3.3.0+)
SQL_RELEASE=sql-shared       # helm/ chart in SQL_NS
CMF_NODEPORT=30080           # control-plane/cmf-nodeport.yaml
MIN_FREE_DISK_GB=20
ROOT=$(cd "$(dirname "$0")/.." && pwd)
AZURE_STORAGE_FILE=$ROOT/azure-storage.txt # git-ignored Azure connection string: filesystem tables on abfs:// (doc/artifacts.md)
AZURE_CONTAINER=cmf          # blob container (ADLS Gen2 file system) of the e2e test's table files
ARTIFACT_STORE_SECRET=cmf-artifact-store # account key of the Azurite artifact store (control-plane/azurite.yaml), generated once
kubectl() { command kubectl --context "$PROFILE" "$@"; }
helm() { command helm --kube-context "$PROFILE" "$@"; }
die() { echo "error: $*" >&2; exit 1; }
TMP_DIR=$(mktemp -d) # generated values files with credentials; removed on exit
chmod 700 "$TMP_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT

# Host and API server up (a stale kubeconfig entry alone makes "minikube status" fail, so read the JSON)
running() {
  { minikube -p "$PROFILE" status -o json 2>/dev/null || true; } | # non-zero exit also for a stale kubeconfig (pipefail)
    jq -e '(if type == "array" then .[0] else . end) | .Host == "Running" and .APIServer == "Running"' >/dev/null
}

# mib <quantity>: Kubernetes memory quantity (Ki, Mi, Gi or bytes) in MiB
mib() {
  case $1 in
    *Ki) echo $((${1%Ki} / 1024)) ;;
    *Mi) echo "${1%Mi}" ;;
    *Gi) echo $((${1%Gi} * 1024)) ;;
    *) echo $(($1 / 1048576)) ;;
  esac
}

# node_size: the minikube container's real limits vs. what the node reports to the scheduler
node_size() {
  local limit_mem limit_cpu limit_swap cpu mem cap_cpu cap_mem
  read -r limit_mem limit_cpu limit_swap < <(docker inspect "$PROFILE" -f '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.MemorySwap}}')
  ((limit_mem > 0)) || limit_mem=$(docker info -f '{{.MemTotal}}') # 0 = no limit: the whole host
  ((limit_cpu > 0)) || limit_cpu=$(($(docker info -f '{{.NCPU}}') * 1000000000))
  read -r cap_cpu cap_mem cpu mem < <(kubectl get node "$PROFILE" -o jsonpath='{.status.capacity.cpu} {.status.capacity.memory} {.status.allocatable.cpu} {.status.allocatable.memory}{"\n"}')
  [[ $cpu == *m ]] && cpu=${cpu%m} || cpu=$((cpu * 1000)) # millicores
  mem=$(mib "$mem") cap_mem=$(mib "$cap_mem")
  limit_mem=$((limit_mem / 1048576)) limit_cpu=$((limit_cpu / 1000000))
  echo "node: container ${limit_cpu}m CPU / ${limit_mem} MiB, capacity ${cap_cpu} CPU / ${cap_mem} MiB, allocatable ${cpu}m CPU / ${mem} MiB"
  ((mem <= limit_mem && cpu <= limit_cpu)) ||
    die "node reports more allocatable than its container has: pods would overcommit and the node thrashes; recreate it (minikube delete, then local/minikube.sh up)"
  ((cap_cpu * 1000 == limit_cpu && cap_mem == limit_mem)) ||
    echo "warning: node capacity is not the container size (minikube not created by local/minikube.sh up); allocatable is what counts"
  [[ $limit_swap == "$((limit_mem * 1048576))" || $limit_swap == 0 ]] ||
    echo "warning: minikube container may swap (MemorySwap $((limit_swap / 1048576)) MiB > memory): a full node swaps instead of evicting pods"
}

# Prerequisites: tools on PATH, a reachable docker daemon, a host big enough for the node, free disk
check() {
  local t missing=() host_cpus host_mem_mb free_gb
  for t in docker minikube kubectl helm jq curl python3; do command -v "$t" >/dev/null || missing+=("$t"); done
  ((${#missing[@]} == 0)) || die "missing tools: ${missing[*]} (see doc/local-cluster.md#prerequisites)"
  docker info >/dev/null 2>&1 || die "docker daemon not reachable: start it and make sure your user can run 'docker info' without sudo"
  [[ $(command helm version --template '{{.Version}}') == v3.* ]] || echo "warning: tested with Helm 3, found $(command helm version --short)"
  host_cpus=$(docker info -f '{{.NCPU}}')
  host_mem_mb=$(($(docker info -f '{{.MemTotal}}') / 1048576))
  free_gb=$(df -Pk "$(docker info -f '{{.DockerRootDir}}')" 2>/dev/null | awk 'NR == 2 { print int($4 / 1048576) }' || true)
  curl -sfI -o /dev/null --max-time 10 https://repo1.maven.org/maven2/ ||
    echo "warning: Maven Central (repo1.maven.org) not reachable: deploy downloads connector JARs from there (pool lib, CMF artifacts)"
  ((${free_gb:-0} >= MIN_FREE_DISK_GB)) || echo "warning: ${free_gb:-unknown} GB free for docker, about $MIN_FREE_DISK_GB GB recommended"
  echo "ok: docker $(docker version -f '{{.Server.Version}}'), $(minikube version --short), kubectl $(command kubectl version --client -o json | jq -r .clientVersion.gitVersion), helm $(command helm version --template '{{.Version}}'), $(jq --version)"
  if running; then
    node_size
    echo "ok: minikube running, host $host_cpus CPUs / $host_mem_mb MiB / ${free_gb:-?} GB free disk"
  else
    ((host_cpus >= CPUS)) || die "docker host has $host_cpus CPUs, the node needs CPUS=$CPUS (lower CPUS or give Docker/WSL more CPUs)"
    ((host_mem_mb >= MEMORY_MB)) || die "docker host has $host_mem_mb MiB, the node needs MEMORY_MB=$MEMORY_MB (lower MEMORY_MB or give Docker/WSL more memory)"
    echo "ok: host $host_cpus CPUs / $host_mem_mb MiB / ${free_gb:-?} GB free disk, new node $CPUS CPUs / $MEMORY_MB MiB"
  fi
}

# limit_node: make the node really CPUS/MEMORY_MB and report that as its capacity (new node, or resize).
# - minikube's docker driver skips --cpus on cgroup v2 hosts and allows 2x memory as swap: set the real limits.
# - kubelet (cAdvisor) takes capacity from /sys/devices/system/cpu/online and MemTotal in /proc/meminfo, which
#   show the host inside a container; a unit in the node bind-mounts container-sized copies before kubelet
#   starts (survives minikube stop/start; pods keep their own /proc and /sys, their limits work via cgroups).
limit_node() {
  docker update --cpus="$CPUS" --cpuset-cpus="0-$((CPUS - 1))" --memory="${MEMORY_MB}m" --memory-swap="${MEMORY_MB}m" "$PROFILE" >/dev/null
  docker exec -i "$PROFILE" sh -c 'cat > /etc/systemd/system/node-size.service' <<EOF
[Unit]
Description=Report the container size, not the host, to kubelet (CPUs online, MemTotal)
DefaultDependencies=no
Before=kubelet.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'mountpoint -q /sys/devices/system/cpu/online || { echo 0-$((CPUS - 1)) > /run/node-size-cpu-online; mount --bind /run/node-size-cpu-online /sys/devices/system/cpu/online; }'
ExecStart=/bin/sh -c 'mountpoint -q /proc/meminfo || { sed "s/^MemTotal:.*/MemTotal:       $((MEMORY_MB * 1024)) kB/" /proc/meminfo > /run/node-size-meminfo; mount --bind /run/node-size-meminfo /proc/meminfo; }'
[Install]
WantedBy=kubelet.service multi-user.target
EOF
  # drop the copies of an earlier size (resize), then mount the new ones
  docker exec "$PROFILE" sh -c 'umount /sys/devices/system/cpu/online /proc/meminfo 2>/dev/null
    systemctl daemon-reload && systemctl enable node-size.service && systemctl restart node-size.service && systemctl restart kubelet'
  minikube -p "$PROFILE" update-context >/dev/null
  for _ in $(seq 60); do # until kubelet re-registered the node with the new capacity
    [[ $(kubectl get node "$PROFILE" -o jsonpath='{.status.capacity.cpu}' 2>/dev/null) == "$CPUS" ]] && break
    sleep 2
  done
  kubectl wait --for=condition=Ready node/"$PROFILE" --timeout=120s >/dev/null
}

up() {
  check
  if running; then
    echo "minikube is running: using it as is"
  elif minikube profile list -o json 2>/dev/null | jq -e --arg p "$PROFILE" '[.valid[]?, .invalid[]?] | any(.Name == $p)' >/dev/null; then
    minikube start -p "$PROFILE" # existing, stopped cluster: start with its own settings
  else
    minikube start -p "$PROFILE" --driver=docker --container-runtime=containerd --kubernetes-version="$K8S_VERSION" \
      --keep-context --nodes=1 --cpus="$CPUS" --memory="${MEMORY_MB}mb" \
      --extra-config=kubelet.system-reserved="cpu=${RESERVED_CPU_M}m,memory=${RESERVED_MEMORY_MB}Mi"
    limit_node
  fi
  minikube -p "$PROFILE" update-context >/dev/null # repair a stale kubeconfig entry
  node_size
  minikube -p "$PROFILE" addons enable storage-provisioner-rancher
  kubectl apply -f "https://github.com/cert-manager/cert-manager/releases/download/$CERT_MANAGER_VERSION/cert-manager.yaml" >/dev/null
  kubectl -n cert-manager wait --for=condition=Available deploy --all --timeout=300s
}


# Resize the running node in place: container limits, reported capacity, kubelet restart. Pods keep running.
resize() {
  running || die "minikube is not running: run 'local/minikube.sh up' first"
  local host_cpus host_mem_mb
  host_cpus=$(docker info -f '{{.NCPU}}') host_mem_mb=$(($(docker info -f '{{.MemTotal}}') / 1048576))
  ((host_cpus >= CPUS && host_mem_mb >= MEMORY_MB)) || die "docker host has $host_cpus CPUs / $host_mem_mb MiB, less than CPUS=$CPUS / MEMORY_MB=$MEMORY_MB"
  limit_node
  node_size
}

cmf_api() { echo "http://$(minikube -p "$PROFILE" ip):$CMF_NODEPORT/cmf/api/v1"; }

# cmf <method> <path> [body file, - = stdin] [content type]: CMF REST call; prints the body, fails with CMF's
# error on HTTP >= 400. Bodies are YAML unless a content type is given.
cmf() {
  local out code
  out=$(curl -s -w '\n%{http_code}' -X "$1" "$(cmf_api)$2" ${3:+-H "Content-Type: ${4:-application/yaml}" --data-binary "@$3"})
  code=${out##*$'\n'}
  ((code < 400)) || die "CMF $1 $2: HTTP $code $(head -c 300 <<<"${out%$'\n'*}")"
  echo "${out%$'\n'*}"
}

# CFK custom resources of the helm/ chart (status columns: CFK state, CMF sync)
SQL_CRS=cmfrestclass,flinkenvironment,flinkcomputepool,flinksecret,flinkenvironmentsecretmapping,flinkkafkacatalog,flinkkafkadatabase

# CMF artifacts of the environment: open-source connector/format JARs for tables in _env_<env> (customer code, not
# supported by Confluent; doc/artifacts.md).
# <name> <sql-artifact-type> <sql-artifact-identifier> <Maven Central path>[,<path>...]: several paths are merged into
# one JAR (local/merge-jars.py); CMF resolves an identifier to exactly one artifact, the JDBC connector of Flink 2.x is
# split into core, dialect, driver and OpenLineage JARs, and Parquet needs Hadoop (shaded client JARs).
MAVEN=https://repo1.maven.org/maven2
CMF_ARTIFACTS=(
  "flink-connector-files.jar connector filesystem org/apache/flink/flink-connector-files/2.3.0/flink-connector-files-2.3.0.jar"
  "flink-csv.jar format csv org/apache/flink/flink-csv/2.3.0/flink-csv-2.3.0.jar"
  "flink-json.jar format json org/apache/flink/flink-json/2.3.0/flink-json-2.3.0.jar"
  "flink-parquet.jar format parquet org/apache/flink/flink-sql-parquet/2.3.0/flink-sql-parquet-2.3.0.jar,org/apache/hadoop/hadoop-client-api/3.3.6/hadoop-client-api-3.3.6.jar,org/apache/hadoop/hadoop-client-runtime/3.3.6/hadoop-client-runtime-3.3.6.jar"
  "flink-connector-jdbc.jar connector jdbc org/apache/flink/flink-connector-jdbc-core/4.1.0-2.2/flink-connector-jdbc-core-4.1.0-2.2.jar,org/apache/flink/flink-connector-jdbc-postgres/4.1.0-2.2/flink-connector-jdbc-postgres-4.1.0-2.2.jar,org/postgresql/postgresql/42.7.15/postgresql-42.7.15.jar,io/openlineage/openlineage-sql-java/1.32.0/openlineage-sql-java-1.32.0.jar,io/openlineage/openlineage-java/1.32.0/openlineage-java-1.32.0.jar"
)

# maven_get <path> <file>: download from Maven Central, checked against its .sha1
maven_get() {
  curl -fsSL --retry 3 -o "$2" "$MAVEN/$1" || die "download $MAVEN/$1"
  [[ $(sha1sum "$2" | cut -d' ' -f1) == "$(curl -fsSL --retry 3 "$MAVEN/$1.sha1" | cut -c1-40)" ]] || die "checksum mismatch: $MAVEN/$1"
}

# Upload the missing CMF_ARTIFACTS to the environment, labeled so CMF resolves the connector/format identifier to them
upload_artifacts() {
  local env a name type id paths p parts
  env=$(sql_env)
  for a in "${CMF_ARTIFACTS[@]}"; do
    read -r name type id paths <<<"$a"
    # READY: nothing to do. Any other phase (FILE_MISSING after the artifact store changed or lost its volume): replace
    case $(curl -sf "$(cmf_api)/environments/$env/artifacts/$name" | jq -r .status.phase || true) in
      READY) continue ;;
      "") ;;
      *) cmf DELETE "/environments/$env/artifacts/$name" >/dev/null ;;
    esac
    parts=()
    for p in ${paths//,/ }; do maven_get "$p" "$TMP_DIR/${p##*/}"; parts+=("$TMP_DIR/${p##*/}"); done
    if ((${#parts[@]} == 1)); then
      cp "${parts[0]}" "$TMP_DIR/$name"
    else
      python3 -I "$ROOT/local/merge-jars.py" "$TMP_DIR/$name" "${parts[@]}" || die "merging $name failed"
    fi
    jq -n --arg n "$name" --arg t "$type" --arg i "$id" '{apiVersion: "cmf.confluent.io/v1", kind: "Artifact", spec: {},
      metadata: {name: $n, labels: {"cmf.confluent.io/sql-artifact-type": $t, "cmf.confluent.io/sql-artifact-identifier": $i}}}' >"$TMP_DIR/$name.json"
    curl -sf -X POST "$(cmf_api)/environments/$env/artifacts" -F "artifact=@$TMP_DIR/$name.json;type=application/json" \
      -F "file=@$TMP_DIR/$name;filename=$name;type=application/java-archive" >/dev/null || die "upload of artifact $name to CMF failed"
    echo "uploaded CMF artifact $name ($type $id, ${#parts[@]} JAR(s))"
  done
}

# azure_value <field>: field of the Azure connection string in azure-storage.txt (AccountName, AccountKey, ...)
azure_value() { tr ';' '\n' <"$AZURE_STORAGE_FILE" | sed -n "s/^$1=//p" | tr -d '\r\n'; }

deploy() {
  running || die "minikube is not running: run 'local/minikube.sh up' first"
  local ns pool phase=""
  for ns in "$CONTROL_PLANE_NS" "$SQL_NS"; do # the operator creates its job service account in SQL_NS
    kubectl create ns "$ns" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  done
  command helm repo list -o json 2>/dev/null | jq -e --arg u "$CONFLUENT_HELM_REPO" 'any(.[]; .url == $u)' >/dev/null ||
    command helm repo add confluentinc "$CONFLUENT_HELM_REPO" >/dev/null
  command helm repo update confluentinc >/dev/null
  helm upgrade --install cp-flink-kubernetes-operator confluentinc/flink-kubernetes-operator --version "$FLINK_OPERATOR_CHART" \
    -n "$CONTROL_PLANE_NS" -f "$ROOT/control-plane/flink-kubernetes-operator.yaml" --wait --timeout 10m \
    --set-string operatorPod.annotations.config-sha="$(sha256sum "$ROOT/control-plane/flink-kubernetes-operator.yaml" | cut -c1-12)" \
    >/dev/null # the annotation restarts the operator when its values (config) change
  echo "installed CP Flink Kubernetes Operator (chart $FLINK_OPERATOR_CHART)"
  # Artifact store: Azurite with a generated account key (Secret, read by Azurite, CMF and - through the sql-shared
  # value artifactStore - the pool). Credentials go into generated values files, never into arguments.
  kubectl -n "$CONTROL_PLANE_NS" get secret "$ARTIFACT_STORE_SECRET" >/dev/null 2>&1 ||
    kubectl -n "$CONTROL_PLANE_NS" create secret generic "$ARTIFACT_STORE_SECRET" --from-file=account-key=<(head -c 32 /dev/urandom | base64 -w0) >/dev/null
  kubectl apply -f "$ROOT/control-plane/azurite.yaml" >/dev/null
  kubectl -n "$CONTROL_PLANE_NS" rollout status deploy/azurite --timeout=5m >/dev/null
  kubectl -n "$CONTROL_PLANE_NS" delete secret cmf-azure-storage --ignore-not-found >/dev/null # before Azurite: Azure key for CMF
  echo "installed Azurite (CMF artifact store, wasb://cmf@cmfartifacts.$CONTROL_PLANE_NS.svc.cluster.local/artifacts)"
  local pool_values=(-f "$TMP_DIR/pool-storage.json") account="" key=""
  # Azure storage account of the filesystem tables (optional): its key for the pool (sql-shared value azureStorage)
  if [[ -f $AZURE_STORAGE_FILE ]]; then
    account=$(azure_value AccountName) key=$(azure_value AccountKey)
    [[ -n $account && -n $key ]] || die "$AZURE_STORAGE_FILE: expected an Azure connection string with AccountName and AccountKey"
    echo "filesystem tables: abfs://<container>@$account.dfs.core.windows.net (azure-storage.txt)"
  else
    echo "no azure-storage.txt (Azure connection string): no filesystem tables on Azure"
  fi
  kubectl -n "$CONTROL_PLANE_NS" get secret "$ARTIFACT_STORE_SECRET" -o json |
    jq --arg a "$account" --arg k "$key" '{artifactStore: {accountKey: (.data["account-key"] | @base64d)},
      azureStorage: {accountName: $a, accountKey: $k}}' >"$TMP_DIR/pool-storage.json"
  helm upgrade --install cmf confluentinc/confluent-manager-for-apache-flink --version "$CMF_CHART" \
    -n "$CONTROL_PLANE_NS" -f "$ROOT/control-plane/cmf.yaml" --wait --timeout 10m >/dev/null
  kubectl apply -f "$ROOT/control-plane/cmf-nodeport.yaml" >/dev/null
  echo "installed CMF (chart $CMF_CHART), REST API $(cmf_api)"
  for _ in $(seq 60); do curl -sf -o /dev/null "$(cmf_api)/environments" && break; sleep 2; done
  helm upgrade --install confluent-operator confluentinc/confluent-for-kubernetes --version "$CFK_CHART" \
    -n "$CONTROL_PLANE_NS" -f "$ROOT/control-plane/confluent-for-kubernetes.yaml" --wait --timeout 10m >/dev/null
  echo "installed CFK (chart $CFK_CHART, Flink/CMF Day-2 controllers)"
  local secrets=(--set confluentCloud.enabled=false)
  if [[ -f $ROOT/helm/secrets.yaml ]]; then
    secrets=(-f "$ROOT/helm/secrets.yaml")
  else
    echo "no helm/secrets.yaml (format: helm/secrets.example.yaml): no Confluent Cloud catalog"
  fi
  helm upgrade --install "$SQL_RELEASE" "$ROOT/helm" -n "$SQL_NS" "${secrets[@]}" "${pool_values[@]}" >/dev/null
  echo "installed chart helm/ ($SQL_RELEASE): CFK syncs the CMF resources"
  pool=$(helm get values "$SQL_RELEASE" -n "$SQL_NS" -a -o json | jq -r .computePool.name)
  echo "waiting for compute pool $pool (session cluster; first run pulls the ~1 GB cp-flink-sql image)"
  for _ in $(seq 300); do # CMF deploys statements on a SHARED pool only in phase RUNNING
    # synced by CFK for the current spec (generation), then the phase from CMF itself: right after a spec change
    # the CR still shows the old phase
    phase=$(kubectl -n "$SQL_NS" get flinkcomputepool "$pool" -o jsonpath='{.status.cmfSync.status}/{.metadata.generation}/{.status.observedGeneration}' 2>/dev/null || true)
    if [[ $phase =~ ^Created/([0-9]+)/([0-9]+)$ && ${BASH_REMATCH[1]} == "${BASH_REMATCH[2]}" ]]; then
      phase=$(curl -sf "$(cmf_api)/environments/$(sql_env)/compute-pools/$pool" | jq -r .status.phase || true)
      [[ $phase == RUNNING ]] && break
    fi
    sleep 2
  done
  [[ $phase == RUNNING ]] || die "compute pool $pool not RUNNING after 10 min (CFK sync / CMF phase: $phase)"
  kubectl -n "$SQL_NS" get "${SQL_CRS#cmfrestclass,}" -o jsonpath='{range .items[*]}{.kind}/{.metadata.name}: {.status.cmfSync.status} {.status.cmfSync.errorMessage}{"\n"}{end}' |
    awk '$2 != "Created" {bad = 1} {print} END {exit bad}' >/dev/null || {
      kubectl -n "$SQL_NS" get "$SQL_CRS"; die "not all CFK resources synced to CMF"; }
  upload_artifacts
  status
}

# chart_value <jq path>: value of the installed helm/ chart (defaults included)
chart_value() { helm get values "$SQL_RELEASE" -n "$SQL_NS" -a -o json 2>/dev/null | jq -r "$1 // empty"; }
# CMF environment of the installed chart (environment catalog _env_<name>); empty if not installed
sql_env() { chart_value .environment.name; }

run_tests() {
  local fs_path=""
  [[ ! -f $AZURE_STORAGE_FILE ]] || fs_path=abfs://$AZURE_CONTAINER@$(azure_value AccountName).dfs.core.windows.net/data/cmf_e2e_fs
  CONTEXT=$PROFILE CMF_URL=${CMF_URL:-$(cmf_api | sed 's|/cmf/api/v1$||')} FLINK_ENV=$(sql_env) FS_PATH=${FS_PATH:-$fs_path} \
    "$ROOT/tests/cmf-rest-e2e/run.sh"
}

status() {
  local env
  kubectl get pods -n "$CONTROL_PLANE_NS"
  kubectl get flinkdeployment,pods -n "$SQL_NS"
  kubectl get "$SQL_CRS" -n "$SQL_NS"
  echo "CMF REST API: $(cmf_api) (web UI: $(cmf_api | sed 's|/cmf/api/v1$||')/)"
  for env in $(cmf GET /environments | jq -r '.items[].name'); do
    echo "--- environment $env (catalog _env_$env, database default)"
    cmf GET "/environments/$env/compute-pools" | jq -r '.items[] | "compute pool \(.metadata.name): \(.spec.type), \(.spec.clusterSpec.flinkVersion), phase \(.status.phase)"'
    cmf GET "/environments/$env/statements" | jq -r '.items[] | "statement \(.metadata.name): \(.status.phase)"'
  done
}

# Statements first (not managed by the chart), then the environment catalog's tables, views and artifacts (while the
# pool still runs statements), then the chart's CFK resources one kind at a time, children first:
# CFK deletes each from CMF (the pool's Flink deployment with it), which refuses a catalog with databases, a mapping
# in use and an environment with children, and it needs the CMFRestClass and the Kubernetes Secrets until the end.
# Then CFK, CMF and the operator. Deleting the namespaces also deletes the CMF database PVC. minikube stays.
# ddl <env> <pool> <name> <sql>: run a DDL/SHOW statement in _env_<env>.default, print its result rows' first column
ddl() {
  local st="/environments/$1/statements" p=""
  jq -n --arg n "$3" --arg p "$2" --arg c "_env_$1" --arg s "$4" '{apiVersion: "cmf.confluent.io/v1", kind: "Statement",
    metadata: {name: $n}, spec: {computePoolName: $p, statement: $s,
    properties: {"sql.current-catalog": $c, "sql.current-database": "default"}}}' | cmf POST "$st" - application/json >/dev/null
  for _ in $(seq 60); do
    p=$(cmf GET "$st/$3" | jq -r .status.phase)
    [[ $p == COMPLETED || $p == FAILED ]] && break
    sleep 2
  done
  [[ $p == COMPLETED ]] || die "statement $3 ($4): ${p:-no phase} $(cmf GET "$st/$3" | jq -r .status.detail)"
  cmf GET "$st/$3" | jq -r '.result.results.data[]?.row[0]'
  cmf DELETE "$st/$3" >/dev/null
}

# Empty the environment catalog: CMF refuses to delete an environment with tables, views or artifacts. Needs the pool.
clear_env_catalog() {
  local env=$1 pool=$2 v t a views
  views=$(ddl "$env" "$pool" teardown-show-views "SHOW VIEWS")
  for v in $views; do ddl "$env" "$pool" teardown-drop "DROP VIEW \`$v\`" >/dev/null; done
  for t in $(ddl "$env" "$pool" teardown-show-tables "SHOW TABLES"); do
    grep -qxF "$t" <<<"$views" || ddl "$env" "$pool" teardown-drop "DROP TABLE \`$t\`" >/dev/null
  done
  for a in $(cmf GET "/environments/$env/artifacts?size=100" | jq -r '.items[].metadata.name'); do
    cmf DELETE "/environments/$env/artifacts/$a" >/dev/null
  done
  echo "emptied environment catalog _env_$env (tables, views, artifacts)"
}

delete() {
  running || die "minikube is not running"
  local s r env pool
  env=$(sql_env) pool=$(chart_value .computePool.name)
  if [[ -n $env ]] && curl -sf -o /dev/null "$(cmf_api)/environments/$env"; then
    for s in $(cmf GET "/environments/$env/statements?size=100" | jq -r '.items[].metadata.name'); do cmf DELETE "/environments/$env/statements/$s" >/dev/null; done
    if curl -sf -o /dev/null "$(cmf_api)/environments/$env/compute-pools/$pool"; then clear_env_catalog "$env" "$pool"; fi
  fi
  if helm status "$SQL_RELEASE" -n "$SQL_NS" >/dev/null 2>&1; then
    for r in flinkkafkadatabase flinkkafkacatalog flinkenvironmentsecretmapping flinksecret flinkcomputepool flinkenvironment; do
      kubectl -n "$SQL_NS" delete "$r" --all --wait --timeout=5m
    done
    helm uninstall "$SQL_RELEASE" -n "$SQL_NS" --wait --timeout 5m
  fi
  kubectl -n "$SQL_NS" delete cmfrestclass --all --ignore-not-found # kept by helm uninstall (resource-policy keep)
  for r in confluent-operator cmf cp-flink-kubernetes-operator; do
    if helm status "$r" -n "$CONTROL_PLANE_NS" >/dev/null 2>&1; then helm uninstall "$r" -n "$CONTROL_PLANE_NS" --wait --timeout 5m; fi
  done
  kubectl delete ns "$SQL_NS" "$CONTROL_PLANE_NS" --ignore-not-found --wait --timeout=5m
}

case ${1:-} in
  check) check ;;
  up) up ;;
  deploy) deploy ;;
  test) run_tests ;;
  all) up && deploy && run_tests ;;
  status) status ;;
  use) command kubectl config use-context "$PROFILE" ;;
  resize) resize ;;
  stop) minikube stop -p "$PROFILE" ;;
  delete) delete ;;
  *) sed -n '2,/^set -euo/{/^#/p}' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
