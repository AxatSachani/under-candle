#!/usr/bin/env bash
# Repeatable load test of one API build, run from the repository root:
#
#   [COPIES=n] backend/scripts/loadtest.sh <image> <users> <seconds> <profile old|new|sockets> [label]
#
# Starts COPIES (default 1) read-only API containers from <image> (INGEST_ENABLED=false: they
# record nothing and evaluate no alerts) on the compose network, warms them up, runs
# scripts/loadtest.py against them with simulated terminals (spread round-robin, like the
# gateway), samples their CPU and memory with `docker stats` and, for builds that publish
# metrics, their event-loop lag, and prints one JSON line with everything measured.
#
# Safety: every test container has a memory cap, and a watchdog stops the test if the live
# recorder stops storing BTC trades for WATCHDOG_SECONDS (default 20). The recording services
# themselves are never touched. Above ~50 users, run against a test copy of ClickHouse
# (backend/scripts/test_clickhouse.sh up; TARGET_CLICKHOUSE=ofi-ch-test) and cap CPUs
# (TARGET_CPUS per copy, GENERATOR_CPUS) so the live services keep their cores.
#
# To compare against an older commit, build its backend first, for example:
#   git worktree add /tmp/ofi-old <commit> && docker build -t ofi-loadtest-old /tmp/ofi-old/backend
set -euo pipefail

IMAGE=${1:?image}
USERS=${2:?users}
SECONDS_RUN=${3:?seconds}
PROFILE=${4:?profile}
LABEL=${5:-$PROFILE}
COPIES=${COPIES:-1}
PROJECT=${COMPOSE_PROJECT:-order-flow-intelligence1}
NETWORK="${PROJECT}_default"
GENERATOR_IMAGE=${GENERATOR_IMAGE:-${PROJECT}-api}
TARGET_MEMORY=${TARGET_MEMORY:-2g}
GENERATOR_MEMORY=${GENERATOR_MEMORY:-3g}
WATCHDOG_SECONDS=${WATCHDOG_SECONDS:-20}
TARGET_CLICKHOUSE=${TARGET_CLICKHOUSE:-clickhouse}
TARGET_CPU_ARGS=(); [[ -n "${TARGET_CPUS:-}" ]] && TARGET_CPU_ARGS=(--cpus "$TARGET_CPUS")
GENERATOR_CPU_ARGS=(); [[ -n "${GENERATOR_CPUS:-}" ]] && GENERATOR_CPU_ARGS=(--cpus "$GENERATOR_CPUS")
# TARGET_ENV="KEY=value ..." sets extra settings on the server copies only (e.g. CLICKHOUSE_READ_CONCURRENCY=16).
TARGET_ENV_ARGS=(); for pair in ${TARGET_ENV:-}; do TARGET_ENV_ARGS+=(-e "$pair"); done
# TARGET_WORKERS=n runs n server processes per copy, as the api service does (uvicorn --workers).
TARGET_COMMAND=(); [[ -n "${TARGET_WORKERS:-}" ]] && TARGET_COMMAND=(uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers "$TARGET_WORKERS")
STATS=$(mktemp)
LAG=$(mktemp)
ABORTED=$(mktemp)
TARGETS=()
for index in $(seq "$COPIES"); do TARGETS+=("loadtest-target-$index"); done
URLS=$(printf 'http://%s:8000,' "${TARGETS[@]}"); URLS=${URLS%,}
# STREAM_COPIES=n: live sockets go to n separate single-process servers (the stream role), capped
# at STREAM_CPUS each; HTTP stays on the targets.
STREAMS=()
for index in $(seq "${STREAM_COPIES:-0}"); do STREAMS+=("loadtest-stream-$index"); done
STREAM_URLS=""
if (( ${#STREAMS[@]} )); then STREAM_URLS=$(printf 'http://%s:8000,' "${STREAMS[@]}"); STREAM_URLS=${STREAM_URLS%,}; fi
ALL=("${TARGETS[@]}" ${STREAMS[@]+"${STREAMS[@]}"})

# The same environment the compose file gives the api service.
PG_PASSWORD=$(grep -E '^POSTGRES_PASSWORD=' .env | cut -d= -f2- || true)
READ_PASSWORD=$(grep -E '^CLICKHOUSE_READ_PASSWORD=' .env | cut -d= -f2- || true)
# Builds that know the limited read user use it (older ones ignore these settings).
ENV_ARGS=(--env-file .env -e REDIS_URL=redis://redis:6379/0 -e "CLICKHOUSE_HOST=$TARGET_CLICKHOUSE" -e POSTGRES_HOST=postgres
  -e "POSTGRES_PASSWORD=${PG_PASSWORD:-orderflow_dev}" -e INGEST_ENABLED=false -e RESEARCH_PREWARM_ENABLED=false
  -e CLICKHOUSE_READ_USER=api_reader -e "CLICKHOUSE_READ_PASSWORD=$READ_PASSWORD")

cleanup() {
  for pid in ${SAMPLER:-} ${WATCHDOG:-}; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done
  docker rm -f "${ALL[@]}" loadtest-generator >/dev/null 2>&1 || true
  rm -f "$STATS" "$LAG" "$ABORTED"
}
trap cleanup EXIT

docker rm -f "${ALL[@]}" loadtest-generator >/dev/null 2>&1 || true
for stream in ${STREAMS[@]+"${STREAMS[@]}"}; do
  docker run -d --name "$stream" --network "$NETWORK" --memory "$TARGET_MEMORY" ${STREAM_CPUS:+--cpus "$STREAM_CPUS"} "${ENV_ARGS[@]}" -e ROLE=stream "$IMAGE" >/dev/null
done
for target in "${TARGETS[@]}"; do
  docker run -d --name "$target" --network "$NETWORK" --memory "$TARGET_MEMORY" ${TARGET_CPU_ARGS[@]+"${TARGET_CPU_ARGS[@]}"} "${ENV_ARGS[@]}" ${TARGET_ENV_ARGS[@]+"${TARGET_ENV_ARGS[@]}"} "$IMAGE" ${TARGET_COMMAND[@]+"${TARGET_COMMAND[@]}"} >/dev/null
done
for target in "${ALL[@]}"; do
  for _ in $(seq 60); do
    if docker exec "$target" python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=2)" >/dev/null 2>&1; then break; fi
    sleep 1
  done
done

generate() {
  docker run --rm --name loadtest-generator --network "$NETWORK" --memory "$GENERATOR_MEMORY" ${GENERATOR_CPU_ARGS[@]+"${GENERATOR_CPU_ARGS[@]}"} "${ENV_ARGS[@]}" -e PYTHONPATH=/app \
    -v "$PWD/backend/scripts:/app/scripts:ro" "$GENERATOR_IMAGE" python scripts/loadtest.py --target "$URLS" ${STREAM_URLS:+--stream-target "$STREAM_URLS"} "$@"
}

# Warm-up (caches filled, connections made), not measured.
generate --users 2 --duration 15 --profile "$PROFILE" >/dev/null
sleep 3
IDLE=$(docker stats --no-stream --format '{{.CPUPerc}}' "${ALL[@]}" | tr -d '%' | awk '{ sum += $1 } END { printf "%.1f", sum }')

# CPU and memory summed over the copies, one line per sample; event-loop lag p99 per copy where
# the build publishes metrics (metrics:process:api:<container hostname>:1 in Redis).
HOSTS=()
for target in "${ALL[@]}"; do HOSTS+=("$(docker inspect -f '{{.Config.Hostname}}' "$target")"); done
(
  while true; do
    docker stats --no-stream --format '{{.CPUPerc}};{{.MemUsage}}' "${ALL[@]}" | awk -F';' '
      function mib(text,   value) { value = text + 0; if (text ~ /GiB/) value *= 1024; else if (text ~ /KiB/) value /= 1024; return value }
      { gsub("%", "", $1); cpu += $1; split($2, mem, " / "); m += mib(mem[1]) } END { printf "%.1f;%.1f\n", cpu, m }' >> "$STATS"
    for host in "${HOSTS[@]}"; do
      for key in $(docker compose -p "$PROJECT" exec -T redis redis-cli --scan --pattern "metrics:process:*:$host:*" 2>/dev/null); do
        docker compose -p "$PROJECT" exec -T redis redis-cli GET "$key" 2>/dev/null | jq -r '.loop_lag_ms.p99 // empty' 2>/dev/null >> "$LAG" || true
      done
    done
  done
) &
SAMPLER=$!

# Watchdog: the recorder must keep storing BTC trades (it stores within about a second).
(
  sleep 10
  while true; do
    stale=$(docker compose -p "$PROJECT" exec -T clickhouse clickhouse-client -q \
      "SELECT dateDiff('second', max(received_at), now64(3)) FROM orderflow.trades WHERE symbol = 'BTCUSDT' AND received_at > now() - 600" 2>/dev/null || echo 0)
    if [[ "${stale:-0}" =~ ^[0-9]+$ ]] && (( stale > WATCHDOG_SECONDS )); then
      echo "recorder stored no BTC trade for ${stale} s" > "$ABORTED"
      docker rm -f loadtest-generator "${ALL[@]}" >/dev/null 2>&1 || true
      exit 0
    fi
    sleep 5
  done
) &
WATCHDOG=$!

RESULT=$(generate --users "$USERS" --duration "$SECONDS_RUN" --profile "$PROFILE" --label "$LABEL" | tail -1 || true)
for pid in $SAMPLER $WATCHDOG; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done
SAMPLER=
WATCHDOG=

if [[ -s "$ABORTED" ]]; then
  jq -cn --arg label "$LABEL" --arg reason "$(cat "$ABORTED")" --argjson users "$USERS" '{label: $label, users: $users, aborted: $reason}'
  exit 0
fi
CONTAINER=$(awk -F';' '{ n++; cpu += $1; if ($1 > peak) peak = $1; mem += $2; if ($2 > mpeak) mpeak = $2 }
  END { printf "{\"samples\": %d, \"cpu_avg_pct\": %.1f, \"cpu_peak_pct\": %.1f, \"mem_avg_mib\": %.0f, \"mem_peak_mib\": %.0f}", n, n ? cpu / n : 0, peak, n ? mem / n : 0, mpeak }' "$STATS")
SERVER_LAG=$(sort -n "$LAG" | awk '{ v[n++] = $1 } END { if (n) printf "{\"samples\": %d, \"p99_median_ms\": %.1f, \"p99_max_ms\": %.1f}", n, v[int(n / 2)], v[n - 1]; else printf "null" }')
echo "$RESULT" | jq -c --argjson container "$CONTAINER" --arg idle "$IDLE" --argjson lag "$SERVER_LAG" --argjson copies "$COPIES" --arg clickhouse "$TARGET_CLICKHOUSE" --arg workers "${TARGET_WORKERS:-1}" --arg streams "${STREAM_COPIES:-0}" \
  '. + {copies: $copies, workers_per_copy: ($workers | tonumber), stream_copies: ($streams | tonumber), clickhouse_host: $clickhouse, container: ($container + {cpu_idle_pct: ($idle | tonumber)}), server_loop_lag: $lag}'
