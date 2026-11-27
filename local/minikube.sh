#!/usr/bin/env bash
# Shared Flink SQL gateway on the default minikube cluster (profile and context "minikube"):
#
#   confluent-control-plane   CP Flink Kubernetes Operator + CMF, Confluent's upstream Helm charts (control-plane/*.yaml)
#   confluent-sql-shared      CMF Environment + SHARED ComputePool (sql-shared/*.yaml, applied via the CMF REST API):
#                             one Flink 2.3 session cluster; SQL statements go to the CMF REST API (NodePort 30080)
#
# All kubectl/helm calls pin the minikube context; the current context is not changed.
#
#   local/minikube.sh check    verify prerequisites: tools, docker, host CPU/memory/disk, node size vs. container limits
#   local/minikube.sh up       check + create (6 CPU / 16 GiB) or start minikube, local-path storage, cert-manager
#   local/minikube.sh deploy   install/upgrade operator and CMF, apply the CMF resources, wait for the shared pool
#   local/minikube.sh test     e2e test: SQL through the CMF REST API on the shared pool
#   local/minikube.sh all      up + deploy + test (fresh machine: this is the only command needed)
#   local/minikube.sh status   pods, CMF environments, pools and statements
#   local/minikube.sh use      make minikube the current kubectl context
#   local/minikube.sh stop     stop minikube (keeps data)
#   local/minikube.sh delete   remove statements and pool, uninstall CMF and operator, delete both namespaces; minikube stays
#
# Overrides (env), for creating minikube: CPUS, MEMORY_MB, K8S_VERSION. Prerequisites: doc/local-cluster.md#prerequisites
set -euo pipefail

PROFILE=minikube # default minikube cluster
CPUS=${CPUS:-6}
MEMORY_MB=${MEMORY_MB:-16384}
RESERVED_CPU_M=500       # kubelet system-reserved: kept back from pods for kubelet, containerd and the OS
RESERVED_MEMORY_MB=1024
K8S_VERSION=${K8S_VERSION:-v1.37.0}
CERT_MANAGER_VERSION=v1.21.2
CONTROL_PLANE_NS=confluent-control-plane
SQL_NS=confluent-sql-shared # also the CMF environment name
CONFLUENT_HELM_REPO=https://packages.confluent.io/helm
FLINK_OPERATOR_CHART=1.161.2 # confluentinc/flink-kubernetes-operator = CP Flink Kubernetes Operator 1.16.1-cp2
CMF_CHART=2.5.1              # confluentinc/confluent-manager-for-apache-flink = CMF 2.5.1
CMF_NODEPORT=30080           # control-plane/cmf-nodeport.yaml
MIN_FREE_DISK_GB=20
ROOT=$(cd "$(dirname "$0")/.." && pwd)
kubectl() { command kubectl --context "$PROFILE" "$@"; }
helm() { command helm --kube-context "$PROFILE" "$@"; }
die() { echo "error: $*" >&2; exit 1; }

# Host and API server up (a stale kubeconfig entry alone makes "minikube status" fail, so read the JSON)
running() {
  minikube -p "$PROFILE" status -o json 2>/dev/null |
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
  for t in docker minikube kubectl helm jq curl; do command -v "$t" >/dev/null || missing+=("$t"); done
  ((${#missing[@]} == 0)) || die "missing tools: ${missing[*]} (see doc/local-cluster.md#prerequisites)"
  docker info >/dev/null 2>&1 || die "docker daemon not reachable: start it and make sure your user can run 'docker info' without sudo"
  [[ $(command helm version --template '{{.Version}}') == v3.* ]] || echo "warning: tested with Helm 3, found $(command helm version --short)"
  host_cpus=$(docker info -f '{{.NCPU}}')
  host_mem_mb=$(($(docker info -f '{{.MemTotal}}') / 1048576))
  free_gb=$(df -Pk "$(docker info -f '{{.DockerRootDir}}')" 2>/dev/null | awk 'NR == 2 { print int($4 / 1048576) }' || true)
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

# limit_node: make a new node really CPUS/MEMORY_MB and report that as its capacity.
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
  docker exec "$PROFILE" sh -c 'systemctl daemon-reload && systemctl enable --now node-size.service && systemctl restart kubelet'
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

# upsert <collection path> <name> <body file, - = stdin> [content type]: PUT if the resource exists, else POST
upsert() {
  local body=$3
  if [[ $body == - ]]; then body=$(mktemp); cat >"$body"; fi
  if curl -sf -o /dev/null "$(cmf_api)$1/$2"; then
    cmf PUT "$1/$2" "$body" "${4:-}" >/dev/null && echo "updated ${1##*/}/$2"
  else
    cmf POST "$1" "$body" "${4:-}" >/dev/null && echo "created ${1##*/}/$2"
  fi
  [[ $3 != - ]] || rm -f "$body"
}

# apply_docs <collection path> <file>: upsert every YAML document of a file (separated by ---) by its metadata.name
apply_docs() {
  local name
  for name in $(awk '/^metadata:/ {m = 1; next} m && /^  name:/ {print $2; m = 0}' "$2"); do
    awk -v n="  name: $name" 'BEGIN {RS = "---\n"} index($0, n) {printf "%s", $0}' "$2" | upsert "$1" "$name" -
  done
}

# Confluent Cloud catalog: CMF Secrets (sql-shared/secrets.yaml, git-ignored), the environment's secret mappings,
# Kafka catalog "cloud" (Schema Registry) and database "kafka" (Kafka cluster)
apply_confluent_cloud() {
  local d=$ROOT/sql-shared
  if [[ ! -f $d/secrets.yaml ]]; then
    echo "no sql-shared/secrets.yaml (format: secrets.example.yaml): no Confluent Cloud catalog"
    return 0
  fi
  apply_docs /secrets "$d/secrets.yaml"
  apply_docs "/environments/$SQL_NS/secret-mappings" "$d/secret-mappings.yaml"
  apply_docs /catalogs/kafka "$d/kafka-catalog.yaml"
  apply_docs /catalogs/kafka/cloud/databases "$d/kafka-database.yaml"
}

# apply_pool <file>: create the compute pool, or update it if it exists (environments: POST creates or updates)
apply_pool() {
  local name
  name=$(sed -n 's/^  name: *//p' "$1" | head -1)
  if curl -sf -o /dev/null "$(cmf_api)/environments/$SQL_NS/compute-pools/$name"; then
    cmf PUT "/environments/$SQL_NS/compute-pools/$name" "$1" >/dev/null && echo "updated compute pool $name"
  else
    cmf POST "/environments/$SQL_NS/compute-pools" "$1" >/dev/null && echo "created compute pool $name"
  fi
}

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
    -n "$CONTROL_PLANE_NS" -f "$ROOT/control-plane/flink-kubernetes-operator.yaml" --wait --timeout 10m >/dev/null
  echo "installed CP Flink Kubernetes Operator (chart $FLINK_OPERATOR_CHART)"
  helm upgrade --install cmf confluentinc/confluent-manager-for-apache-flink --version "$CMF_CHART" \
    -n "$CONTROL_PLANE_NS" -f "$ROOT/control-plane/cmf.yaml" --wait --timeout 10m >/dev/null
  kubectl apply -f "$ROOT/control-plane/cmf-nodeport.yaml" >/dev/null
  echo "installed CMF (chart $CMF_CHART), REST API $(cmf_api)"
  for _ in $(seq 60); do curl -sf -o /dev/null "$(cmf_api)/environments" && break; sleep 2; done
  cmf POST /environments "$ROOT/sql-shared/environment.yaml" >/dev/null && echo "applied environment $SQL_NS"
  apply_confluent_cloud
  pool=$(sed -n 's/^  name: *//p' "$ROOT/sql-shared/compute-pool.yaml" | head -1)
  if [[ $(apply_pool "$ROOT/sql-shared/compute-pool.yaml" | tee /dev/stderr) == updated* ]]; then
    # an update restarts the session cluster, but the pool reports its old phase RUNNING for a moment
    for _ in $(seq 15); do
      [[ $(cmf GET "/environments/$SQL_NS/compute-pools/$pool" | jq -r .status.phase) != RUNNING ]] && break
      sleep 2
    done
  fi
  echo "waiting for compute pool $pool (session cluster; first run pulls the ~1 GB cp-flink-sql image)"
  for _ in $(seq 300); do # CMF deploys statements on a SHARED pool only in phase RUNNING
    phase=$(cmf GET "/environments/$SQL_NS/compute-pools/$pool" | jq -r .status.phase)
    [[ $phase == RUNNING ]] && break
    sleep 2
  done
  [[ $phase == RUNNING ]] || die "compute pool $pool not RUNNING after 10 min (phase $phase)"
  status
}

run_tests() {
  CONTEXT=$PROFILE CMF_URL=${CMF_URL:-$(cmf_api | sed 's|/cmf/api/v1$||')} FLINK_ENV=$SQL_NS "$ROOT/tests/cmf-rest-e2e/run.sh"
}

status() {
  local env
  kubectl get pods -n "$CONTROL_PLANE_NS"
  kubectl get flinkdeployment,pods -n "$SQL_NS"
  echo "CMF REST API: $(cmf_api) (web UI: $(cmf_api | sed 's|/cmf/api/v1$||')/)"
  for env in $(cmf GET /environments | jq -r '.items[].name'); do
    echo "--- environment $env (catalog _env_$env, database default)"
    cmf GET "/environments/$env/compute-pools" | jq -r '.items[] | "compute pool \(.metadata.name): \(.spec.type), \(.spec.clusterSpec.flinkVersion), phase \(.status.phase)"'
    cmf GET "/environments/$env/statements" | jq -r '.items[] | "statement \(.metadata.name): \(.status.phase)"'
  done
}

# Statements and pools first (CMF removes their Flink deployments), then CMF and the operator; deleting the
# namespaces also deletes the CMF database PVC, so the environment and its catalog go with it. minikube stays.
delete() {
  running || die "minikube is not running"
  local s p r
  if curl -sf -o /dev/null "$(cmf_api)/environments/$SQL_NS"; then
    for s in $(cmf GET "/environments/$SQL_NS/statements" | jq -r '.items[].metadata.name'); do cmf DELETE "/environments/$SQL_NS/statements/$s" >/dev/null; done
    for p in $(cmf GET "/environments/$SQL_NS/compute-pools" | jq -r '.items[].metadata.name'); do
      cmf DELETE "/environments/$SQL_NS/compute-pools/$p" >/dev/null
      for _ in $(seq 60); do curl -sf -o /dev/null "$(cmf_api)/environments/$SQL_NS/compute-pools/$p" || break; sleep 2; done
      echo "deleted compute pool $p"
    done
  fi
  for r in cmf cp-flink-kubernetes-operator; do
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
  stop) minikube stop -p "$PROFILE" ;;
  delete) delete ;;
  *) sed -n '2,/^set -euo/{/^#/p}' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
