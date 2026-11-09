#!/usr/bin/env bash
# A throwaway ClickHouse for load tests, so test traffic never touches the database the live
# recorder writes to. Run from the repository root:
#
#   backend/scripts/test_clickhouse.sh up [hours]   # create it (if needed) and copy the last N hours (default 24)
#   backend/scripts/test_clickhouse.sh down          # remove it and its data
#
# It is created from the same image, schema and config files as the real one, on the compose
# network as `ofi-ch-test`, with CPUs capped (TEST_CLICKHOUSE_CPUS, default 3) so it cannot take
# the cores the live services need. Data is copied from the live server with one INSERT ... SELECT
# per table (a one-off read); trades go in through the materialized views, so the per-minute
# rollups are rebuilt for the copied window. Point loadtest.sh at it with
# TARGET_CLICKHOUSE=ofi-ch-test.
set -euo pipefail

ACTION=${1:-up}
HOURS=${2:-24}
PROJECT=${COMPOSE_PROJECT:-order-flow-intelligence1}
NETWORK="${PROJECT}_default"
NAME=ofi-ch-test
CPUS=${TEST_CLICKHOUSE_CPUS:-3}
CH_PASSWORD=$(grep -E '^CLICKHOUSE_PASSWORD=' .env | cut -d= -f2- || true)
READ_PASSWORD=$(grep -E '^CLICKHOUSE_READ_PASSWORD=' .env | cut -d= -f2- || true)

query() { docker exec "$NAME" clickhouse-client --password "$CH_PASSWORD" -q "$1"; }

if [[ "$ACTION" == "down" ]]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "removed $NAME"
  exit 0
fi

if ! docker inspect "$NAME" >/dev/null 2>&1; then
  docker run -d --name "$NAME" --network "$NETWORK" --cpus "$CPUS" --memory 3g \
    -e CLICKHOUSE_DB=orderflow -e CLICKHOUSE_USER=default -e "CLICKHOUSE_PASSWORD=$CH_PASSWORD" -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \
    -e "CLICKHOUSE_READ_PASSWORD=$READ_PASSWORD" \
    -v "$PWD/deploy/clickhouse/config.d/logging.xml:/etc/clickhouse-server/config.d/logging.xml:ro" \
    -v "$PWD/deploy/clickhouse/users.d/logging.xml:/etc/clickhouse-server/users.d/logging.xml:ro" \
    -v "$PWD/deploy/clickhouse/users.d/api-reader.xml:/etc/clickhouse-server/users.d/api-reader.xml:ro" \
    clickhouse/clickhouse-server:24.8 >/dev/null
  # The image first runs a temporary server to create the user and database, then replaces its
  # entrypoint script (process 1) with the real server: wait for that, then for queries.
  for _ in $(seq 120); do [[ "$(docker exec "$NAME" cat /proc/1/comm 2>/dev/null)" == clickhouse-serv* ]] && break; sleep 1; done
  for _ in $(seq 60); do query "SELECT 1" >/dev/null 2>&1 && break; sleep 1; done
  # The schema is applied here (not by the image's init scripts, which run in that temporary server).
  for file in backend/sql/*.sql; do docker exec -i "$NAME" clickhouse-client --password "$CH_PASSWORD" --database orderflow --multiquery < "$file"; done
fi

SOURCE="remote('${PROJECT}-clickhouse-1:9000', orderflow.%s, 'default', '$CH_PASSWORD')"
SINCE=$(query "SELECT toString(toStartOfMinute(now() - INTERVAL $HOURS HOUR))")
# Raw order books are copied for the last two hours only (their views rebuild the 10 s rollups
# for that span); older history comes as rollups. One cut-off, so nothing is counted twice.
CUT=$(query "SELECT toString(toStartOfMinute(now() - INTERVAL 2 HOUR))")
for table in footprint_1m bars_1m orderbook_levels_10s orderbook_snapshots_10s orderbook_depth_levels_10s orderbook_depth_snapshots_10s \
             trades orderbook_snapshots orderbook_depth; do
  query "TRUNCATE TABLE IF EXISTS orderflow.$table"
done
for table in orderbook_levels_10s orderbook_snapshots_10s orderbook_depth_levels_10s orderbook_depth_snapshots_10s; do
  query "INSERT INTO orderflow.$table SELECT * FROM $(printf "$SOURCE" "$table") WHERE bucket >= '$SINCE' AND bucket < '$CUT'"
done
# Trades refill footprint_1m and bars_1m through their views.
query "INSERT INTO orderflow.trades SELECT * FROM $(printf "$SOURCE" trades) WHERE event_time >= '$SINCE'"
query "INSERT INTO orderflow.orderbook_snapshots SELECT * FROM $(printf "$SOURCE" orderbook_snapshots) WHERE event_time >= '$CUT'"
query "INSERT INTO orderflow.orderbook_depth SELECT * FROM $(printf "$SOURCE" orderbook_depth) WHERE event_time >= '$CUT'"
for table in trades footprint_1m bars_1m orderbook_levels_10s orderbook_snapshots orderbook_depth; do
  echo "$table: $(query "SELECT count() FROM orderflow.$table") rows"
done
# Queries use the per-minute rollups once this marker exists (as on the real server).
query "INSERT INTO orderflow.rollup_state SELECT * FROM $(printf "$SOURCE" rollup_state)"
echo "test ClickHouse ready: $NAME (last $HOURS h, data up to $(query "SELECT max(event_time) FROM orderflow.trades"))"
