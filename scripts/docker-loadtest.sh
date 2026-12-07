#!/usr/bin/env bash
# Overload test of the hydrate server in a resource limited container.
#
# Builds the fixture app (test/fixture) with this checkout's dist/ into an image (test/Dockerfile),
# runs it with a CPU and memory limit and drives it with k6 (test/loadtest.k6.js) while polling
# /healthz. Exits non-zero when a criterion fails:
#   - k6 thresholds: /healthz never fails, p99 < 500 ms; no render answer after more than 5 s;
#     at least one successful render (plus a smoke check of the hydrated markup up front)
#   - the container was not OOM killed or restarted and its Docker healthcheck stayed healthy
#   - peak memory of the container stayed below the limit
#
# With --baseline the same test also runs against the dist/ of BASELINE_REF (default: 2.0.0 on
# main) for comparison. That run is reported only and never affects the exit code.
#
# Usage: scripts/docker-loadtest.sh [--baseline] [--duration 60s] [--vus 20]
# Environment: CPUS (2), MEMORY (500m), HYDRATE_CONCURRENCY (2), BASELINE_REF (6d8c542)
set -euo pipefail

cd "$(dirname "$0")/.."

CPUS=${CPUS:-2}
MEMORY=${MEMORY:-500m}
HYDRATE_CONCURRENCY=${HYDRATE_CONCURRENCY:-2}
BASELINE_REF=${BASELINE_REF:-6d8c542}
DURATION=60s
VUS=20
BASELINE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --baseline) BASELINE=1 ;;
    --duration) DURATION=$2; shift ;;
    --vus) VUS=$2; shift ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done

NETWORK=hydrate-loadtest
OUT_ROOT=test/.loadtest
mkdir -p "$OUT_ROOT"

cleanup() {
  docker rm -f hydrate-loadtest-server >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NETWORK" >/dev/null 2>&1 || true

# Memory limit in bytes, for the peak comparison.
memory_bytes() {
  local value=$1 number unit
  number=${value%[kKmMgG]}
  unit=${value#"$number"}
  case "$unit" in
    k|K) echo $((number * 1024)) ;;
    m|M) echo $((number * 1024 * 1024)) ;;
    g|G) echo $((number * 1024 * 1024 * 1024)) ;;
    *) echo "$number" ;;
  esac
}

cgroup_value() {
  docker exec hydrate-loadtest-server sh -c "$1" 2>/dev/null || echo 0
}

metric_value() {
  echo "$2" | awk -v name="$1" '$1 == name {print $2}' | head -n 1
}

# run_test <label> <image> <report only: 0|1>; sets FAILED=1 on a failed criterion
run_test() {
  local label=$1 image=$2 report_only=$3
  local out="$OUT_ROOT/$label"
  rm -rf "$out" && mkdir -p "$out"

  echo
  echo "=== $label: $image, --cpus=$CPUS --memory=$MEMORY HYDRATE_CONCURRENCY=$HYDRATE_CONCURRENCY, $VUS VUs for $DURATION"

  docker rm -f hydrate-loadtest-server >/dev/null 2>&1 || true
  docker run -d --name hydrate-loadtest-server --network "$NETWORK" \
    --cpus="$CPUS" --memory="$MEMORY" --memory-swap="$MEMORY" \
    -e HYDRATE_CONCURRENCY="$HYDRATE_CONCURRENCY" \
    "$image" >/dev/null

  local status=starting
  for _ in $(seq 1 60); do
    status=$(docker inspect -f '{{.State.Health.Status}}' hydrate-loadtest-server)
    [ "$status" = healthy ] && break
    sleep 1
  done
  if [ "$status" != healthy ]; then
    echo "container did not become healthy (status $status)"
    docker logs --tail 50 hydrate-loadtest-server
    FAILED=1
    return
  fi

  local idle_memory cpu_before cpu_after
  idle_memory=$(cgroup_value 'cat /sys/fs/cgroup/memory.current')
  cpu_before=$(cgroup_value "awk '\$1 == \"usage_usec\" {print \$2}' /sys/fs/cgroup/cpu.stat")
  local throttled_before
  throttled_before=$(cgroup_value "awk '\$1 == \"throttled_usec\" {print \$2}' /sys/fs/cgroup/cpu.stat")

  # Docker keeps only the last five probe results, so sample the probe state during the run
  (
    while docker inspect -f '{{.State.Health.Status}} {{.State.Health.FailingStreak}}' hydrate-loadtest-server 2>/dev/null; do
      sleep 1
    done
  ) >"$out/health.samples" &
  local sampler=$!

  local k6_exit=0
  docker run --rm --network "$NETWORK" -u "$(id -u):$(id -g)" \
    -v "$PWD/test/loadtest.k6.js:/scripts/loadtest.k6.js:ro" -v "$PWD/$out:/out" \
    -e BASE_URL=http://hydrate-loadtest-server:8080 -e DURATION="$DURATION" -e VUS="$VUS" \
    -e K6_WEB_DASHBOARD=true -e K6_WEB_DASHBOARD_EXPORT=/out/report.html \
    grafana/k6:latest run --quiet /scripts/loadtest.k6.js || k6_exit=$?

  kill "$sampler" 2>/dev/null || true
  wait "$sampler" 2>/dev/null || true

  cpu_after=$(cgroup_value "awk '\$1 == \"usage_usec\" {print \$2}' /sys/fs/cgroup/cpu.stat")
  local throttled_after
  throttled_after=$(cgroup_value "awk '\$1 == \"throttled_usec\" {print \$2}' /sys/fs/cgroup/cpu.stat")
  local peak_memory metrics oom_killed restarts health
  peak_memory=$(cgroup_value 'cat /sys/fs/cgroup/memory.peak')
  metrics=$(docker exec hydrate-loadtest-server wget -qO- http://127.0.0.1:8080/metrics 2>/dev/null || true)
  oom_killed=$(docker inspect -f '{{.State.OOMKilled}}' hydrate-loadtest-server)
  restarts=$(docker inspect -f '{{.RestartCount}}' hydrate-loadtest-server)
  health=$(docker inspect -f '{{.State.Health.Status}}' hydrate-loadtest-server)
  local running unhealthy_probes
  running=$(docker inspect -f '{{.State.Running}}' hydrate-loadtest-server)
  # highest failing streak seen, so a single failed probe counts, not only three in a row
  unhealthy_probes=$(awk '$2 > max {max = $2} END {print max + 0}' "$out/health.samples")
  docker logs hydrate-loadtest-server >"$out/server.log" 2>&1 || true

  local renders_ok cpu_seconds
  renders_ok=$(metric_value 'hydrate_renders_total{result="ok"}' "$metrics")
  cpu_seconds=$(awk -v a="$cpu_before" -v b="$cpu_after" 'BEGIN {printf "%.1f", (b - a) / 1000000}')

  {
    echo "label=$label image=$image"
    echo "renders_ok=${renders_ok:-0} cpu_seconds=$cpu_seconds renders_per_cpu_second=$(awk -v r="${renders_ok:-0}" -v c="$cpu_seconds" 'BEGIN {printf "%.2f", (c > 0) ? r / c : 0}')"
    # time the whole container was stopped because it had used up its --cpus quota
    echo "cpu_throttled_seconds=$(awk -v a="$throttled_before" -v b="$throttled_after" 'BEGIN {printf "%.1f", (b - a) / 1000000}')"
    echo "memory_idle_mb=$((idle_memory / 1024 / 1024)) memory_peak_mb=$((peak_memory / 1024 / 1024)) memory_limit=$MEMORY"
    echo "oom_killed=$oom_killed restarts=$restarts running=$running health=$health max_failing_probe_streak=$unhealthy_probes k6_exit=$k6_exit"
    for name in timeout max_renders crash startup_failure; do
      echo "worker_restarts_$name=$(metric_value "hydrate_worker_restarts_total{reason=\"$name\"}" "$metrics")"
    done
    for name in ok hydration_error timeout error; do
      echo "renders_$name=$(metric_value "hydrate_renders_total{result=\"$name\"}" "$metrics")"
    done
  } | tee "$out/result.txt"
  echo "k6 report: $out/report.html"

  [ "$report_only" = 1 ] && return

  local problems=()
  [ "$k6_exit" = 0 ] || problems+=("k6 thresholds failed (exit $k6_exit)")
  [ "$oom_killed" = false ] || problems+=("container was OOM killed")
  [ "$restarts" = 0 ] && [ "$running" = true ] || problems+=("container restarted or stopped")
  [ "$health" = healthy ] && [ "$unhealthy_probes" = 0 ] || problems+=("healthcheck not healthy throughout ($health, $unhealthy_probes failed probes)")
  [ "$peak_memory" -gt 0 ] && [ "$peak_memory" -lt "$(memory_bytes "$MEMORY")" ] || problems+=("peak memory $peak_memory not below $MEMORY")

  if [ ${#problems[@]} -gt 0 ]; then
    printf 'FAILED: %s\n' "${problems[@]}"
    FAILED=1
  else
    echo "PASSED"
  fi
}

FAILED=0

docker build -q -f test/Dockerfile -t hydrate-server-loadtest:current . >/dev/null
run_test current hydrate-server-loadtest:current 0

if [ "$BASELINE" = 1 ]; then
  rm -rf test/.baseline && mkdir -p test/.baseline
  git archive "$BASELINE_REF" dist | tar -x -C test/.baseline
  docker build -q -f test/Dockerfile --build-arg DIST_DIR=test/.baseline/dist -t hydrate-server-loadtest:baseline . >/dev/null
  run_test baseline hydrate-server-loadtest:baseline 1
fi

exit $FAILED
