#!/usr/bin/env sh
# Daily backup of the irreplaceable data: accounts, settings, alerts and saved research
# (Postgres). Market trades can be rebuilt from Binance's public archives
# (python -m app.archive_import); order book history cannot, so snapshot the ClickHouse
# volume too if you need it (see deploy/README.md).
#
# Usage (cron, from the repository directory):
#   0 3 * * * cd /srv/order-flow-intelligence && ./deploy/backup.sh >> backups/backup.log 2>&1
set -eu
# The project name comes from docker-compose.yml (or COMPOSE_PROJECT_NAME, which compose reads
# itself). A hard-coded default here once named a different project than the running stack.
KEEP_DAYS=${KEEP_DAYS:-14}
mkdir -p backups
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
FILE="backups/postgres-$STAMP.sql.gz"
docker compose exec -T postgres pg_dump -U orderflow -d orderflow --no-owner | gzip > "$FILE"
# A dump that did not finish is not a backup.
gzip -t "$FILE"
find backups -name 'postgres-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -u +%FT%TZ) backup ok: $FILE ($(du -h "$FILE" | cut -f1))"
