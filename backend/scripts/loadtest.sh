#!/usr/bin/env bash
# Repeatable load test of one API build, run from the repository root:
#
#   backend/scripts/loadtest.sh <image> <users> <seconds> <profile old|new|sockets> [label]
#
# Starts a read-only API container from <image> (INGEST_ENABLED=false: it records nothing and
# evaluates no alerts) on the compose network, warms it up, runs scripts/loadtest.py against it
# with simulated terminals, samples the container's CPU and memory with `docker stats`, and
# prints one JSON line with everything measured. The recording services are not touched.
#
# To compare against an older commit, build its backend first, for example:
#   git worktree add /tmp/ofi-old <commit> && docker build -t ofi-loadtest-old /tmp/ofi-old/backend
set -euo pipefail

IMAGE=${1:?image}
USERS=${2:?users}
SECONDS_RUN=${3:?seconds}
PROFILE=${4:?profile}
LABEL=${5:-$PROFILE}
PROJECT=${COMPOSE_PROJECT:-order-flow-intelligence1}
NETWORK="${PROJECT}_default"
GENERATOR_IMAGE=${GENERATOR_IMAGE:-${PROJECT}-api}
TARGET=loadtest-target
STATS=$(mktemp)

# The same environment the compose file gives the api service.
PG_PASSWORD=$(grep -E '^POSTGRES_PASSWORD=' .env | cut -d= -f2- || true)
ENV_ARGS=(--env-file .env -e REDIS_URL=redis://redis:6379/0 -e CLICKHOUSE_HOST=clickhouse -e POSTGRES_HOST=postgres
  -e "POSTGRES_PASSWORD=${PG_PASSWORD:-orderflow_dev}" -e INGEST_ENABLED=false -e RESEARCH_PREWARM_ENABLED=false)

cleanup() {
  [[ -n "${SAMPLER:-}" ]] && kill "$SAMPLER" 2>/dev/null || true
  docker rm -f "$TARGET" >/dev/null 2>&1 || true
  rm -f "$STATS"
}
trap cleanup EXIT

docker rm -f "$TARGET" >/dev/null 2>&1 || true
docker run -d --name "$TARGET" --network "$NETWORK" "${ENV_ARGS[@]}" "$IMAGE" >/dev/null
for _ in $(seq 60); do
  if docker exec "$TARGET" python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=2)" >/dev/null 2>&1; then break; fi
  sleep 1
done

generate() {
  docker run --rm --network "$NETWORK" "${ENV_ARGS[@]}" -e PYTHONPATH=/app -v "$PWD/backend/scripts:/app/scripts:ro" "$GENERATOR_IMAGE" \
    python scripts/loadtest.py --target "http://$TARGET:8000" "$@"
}

# Warm-up (caches filled, connections made), not measured.
generate --users 2 --duration 15 --profile "$PROFILE" >/dev/null
sleep 3
IDLE=$(docker stats --no-stream --format '{{.CPUPerc}}' "$TARGET" | tr -d '%')

( while true; do docker stats --no-stream --format '{{.CPUPerc}};{{.MemUsage}}' "$TARGET" >> "$STATS"; done ) &
SAMPLER=$!
RESULT=$(generate --users "$USERS" --duration "$SECONDS_RUN" --profile "$PROFILE" --label "$LABEL" | tail -1)
kill "$SAMPLER" 2>/dev/null || true
wait "$SAMPLER" 2>/dev/null || true
SAMPLER=

# CPU in % of one core; memory in MiB (docker prints e.g. "182.4MiB / 7.6GiB").
CONTAINER=$(awk -F';' '
  function mib(text,   value) { value = text + 0; if (text ~ /GiB/) value *= 1024; else if (text ~ /KiB/) value /= 1024; return value }
  { gsub("%", "", $1); cpu = $1 + 0; split($2, mem, " / "); m = mib(mem[1]); n++; sum += cpu; if (cpu > peak) peak = cpu; if (m > mpeak) mpeak = m; msum += m }
  END { printf "{\"samples\": %d, \"cpu_avg_pct\": %.1f, \"cpu_peak_pct\": %.1f, \"mem_avg_mib\": %.0f, \"mem_peak_mib\": %.0f}", n, n ? sum / n : 0, peak, n ? msum / n : 0, mpeak }' "$STATS")
echo "$RESULT" | jq -c --argjson container "$CONTAINER" --arg idle "$IDLE" '. + {container: ($container + {cpu_idle_pct: ($idle | tonumber)})}'
