# Deploying Undercandle

One server runs the whole stack with Docker Compose: a Caddy gateway (HTTPS), the FastAPI
backend in three roles, the Next.js frontend, Postgres (accounts and per-user data),
ClickHouse (market data) and Redis (live fan-out, caches, rate limits).

```
                        ┌─/api/v1/research/*─► research  (backtests, signal statistics)
Internet ──443──► Caddy ┼─/api, /ws──────────► api × N   (terminal HTTP + live WebSocket)
                        └─other──────────────► frontend
                                ingester (records Binance, evaluates alerts; exactly one)
                                    all share ClickHouse · Postgres · Redis
```

The backend image runs as:

| Service | Does | Copies |
|---|---|---|
| `ingester` | records trades and order books, evaluates alert rules | exactly 1 (two would store every trade twice) |
| `api` | serves the terminal's HTTP API | 1 or more (`--scale api=N`) |
| `stream` | serves the live WebSocket (`/ws/*`), so chart building never delays live data | 1 or more (`--scale stream=N`) |
| `research` | backtests and signal statistics, keeps research bars warm | 1 (more if research load grows) |

## 1. Server

- Linux with Docker Engine and the Compose plugin (v2.24+).
- 4 vCPU, 8 GB RAM, and SSD storage: trades take ~67 MB/day; the full-depth order book
  ~80–150 MB/day plus the top-20 history. Size the disk for the history you keep
  (`ORDERBOOK_RETENTION_DAYS`).
- An always-on host. The order book can only be recorded live (Binance offers no history),
  so a laptop that sleeps leaves gaps in the heatmap; trades are re-fetched by ID either way.
- A DNS `A`/`AAAA` record for your domain (e.g. `app.example.com`) pointing at the server;
  ports 80 and 443 open. Caddy obtains and renews the certificate automatically.
- Keep the clock synced (NTP); sessions and research use UTC.

## 2. Google sign-in

In Google Cloud console → APIs & Services → Credentials, edit the OAuth 2.0 **Web
application** client and add the redirect URI for each environment:

| Environment | Authorized redirect URI |
|---|---|
| Local | `http://localhost:3000/api/v1/auth/google/callback` |
| Production | `https://app.example.com/api/v1/auth/google/callback` |

No "Authorized JavaScript origins" are needed (the exchange happens on the server).
Publish the OAuth consent screen (or add test users) before inviting people.

## 3. Configuration

Create `.env.production` next to `docker-compose.yml` (never commit it):

```
ENVIRONMENT=production
PUBLIC_URL=https://app.example.com
SITE_ADDRESS=app.example.com
GOOGLE_CLIENT_ID=…
GOOGLE_CLIENT_SECRET=…
POSTGRES_PASSWORD=<long random>
CLICKHOUSE_PASSWORD=<long random>
CLICKHOUSE_READ_PASSWORD=<long random>   # the limited user API reads go through
CACHE_SIGNING_KEY=<long random>
ADMIN_EMAILS=                 # accounts that may open /status (system load)
API_WORKERS=1                 # server processes per api container (see Scaling)
AUTH_ALLOWED_EMAILS=          # optional beta allowlist: emails and/or @domains
ORDERBOOK_RETENTION_DAYS=0           # raw order book snapshots; 0 keeps everything
ORDERBOOK_ROLLUP_RETENTION_DAYS=0    # 10 s order book rollups (heatmap history); 0 keeps everything
BINANCE_SYMBOLS=BTCUSDT:0.1          # markets to record: SYMBOL:TICK, comma separated
```

Order books cannot be re-fetched: a retention period deletes that history for good. A common
choice is 7–30 days of raw snapshots and the rollups forever (~25 MB/day).

Generate secrets with `openssl rand -base64 48`. The backend refuses to start in production
with an http URL, missing Google keys or default/empty database passwords.

## 4. First start

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.production up -d --build
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.production ps
curl -fsS https://app.example.com/readyz     # {"status":"ok", ...}
```

Optional: load trade history for research (about a minute and ~67 MB per day; do not run
it while the backend is starting):

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.production \
  exec ingester python -m app.archive_import --days 30          # --symbol ETHUSDT for another market
```

## 5. Operations

- **Health:** `/healthz` (process up) and `/readyz` (Postgres, Redis, ClickHouse). Point an
  uptime monitor at `/readyz`. `/status` (admins: `ADMIN_EMAILS`) shows every process's CPU,
  event-loop lag, requests, ClickHouse queries, live sockets and the recorder's queues.
- **ClickHouse config** (`deploy/clickhouse/`, mounted by the compose file): logging at warnings
  instead of the image's "trace" default, system logs expiring after 7–14 days, and the
  `api_reader` user. Its profile is read-only and caps each query at 4 threads, 60 s and 2 GB,
  so API reads cannot starve the recorder's inserts (which use the default user).
- **Logs:** `docker compose logs -f ingester api research` (rotated: 5 × 20 MB per service). Research
  requests log their stage timings; the feed logs reconnects, backfills and book resyncs.
- **Backups:** `deploy/backup.sh` dumps Postgres (accounts, settings, alerts, saved runs)
  to `backups/` and keeps 14 days; run it daily from cron and copy `backups/` off the
  server. Trades can be rebuilt from Binance's archives; to keep the order book history,
  also snapshot the `clickhouse_data` volume (stop the stack or use ClickHouse `BACKUP`).
- **Upgrades:** `git pull`, then the `up -d --build` command above. Postgres migrations
  (`backend/pg`) and ClickHouse schema files (`backend/sql`) apply at startup; never edit
  an applied Postgres migration, add a new one. Database images are the exception: a new
  Postgres major version cannot open the old data directory (dump with `backup.sh`, start the
  new version on an empty volume, restore), and a ClickHouse jump of more than a year or so
  should go through its LTS releases one at a time, after a `clickhouse_data` snapshot.
- **Restarts:** the feed resumes from the last stored trade and re-fetches missed trades by
  ID (up to `BINANCE_BACKFILL_MAX_HOURS`); order books missed while down stay missing.
- **Derivatives data** (`BINANCE_DERIVATIVES_ENABLED`, default on): liquidations, mark price and
  funding (streams), open interest (polled every 10 s; 30 days of 5-minute history imported at
  start, from where the stored history ends) and funding settlements (90 days, re-checked every
  10 minutes). Binance reports at most one liquidation per market per second and keeps no
  liquidation history: those totals are a lower bound, and a recorder outage leaves them empty.
- **Spot reference trades** (`BINANCE_SPOT_ENABLED`, default on): Binance spot trades of each
  perpetual's symbol, stored in `trades` as exchange `BINANCE_SPOT` (gaps re-fetched by ID like the
  perpetual's), for the spot vs perp CVD pane. Not a market: no chart, alerts or live fan-out.
  Roughly doubles trade storage.
- **Pulled walls:** detected live by the recorder (no setting; perpetual markets only): large
  resting orders that disappeared, untraded, as price came toward them. Nothing is detected while
  the recorder is down or rebuilding its book, and only within the depth its book keeps. Events
  carry the rule version they were found under; to re-check thresholds against recorded history
  run `backend/scripts/pulled_walls_replay.py` (reads ClickHouse in small chunks).
- **Iceberg candidates:** the recorder also stores, in `iceberg_candidates`, price levels where
  taker orders filled more than the book showed just before (from its 100 ms depth updates).
  These are calibration data for now: not shown in the terminal.

## 6. Security model

- Google OAuth code flow with PKCE, state and nonce; the ID token is verified against
  Google's keys. Sessions are random 256-bit tokens in HttpOnly, Secure, SameSite=Lax
  cookies; only SHA-256 hashes are stored. Every data route and the WebSocket require a
  session; state-changing requests must come from `PUBLIC_URL`'s origin.
- Only the gateway is published. Databases have no host ports in production.
- Caddy sets HSTS (honoured once the site is served over HTTPS), CSP, frame denial and other
  security headers.
- Per-user limits: research requests per minute, alert rules, saved runs, settings size.
- The platform is analytics only: it never holds exchange keys and never places orders.

## 7. Scaling

- **More users:** each `api` container runs `API_WORKERS` processes (default 1). Live results are
  computed once for every process and container (`backend/app/sharing.py`: a Redis lock and
  one-second shared result per view), so extra processes add capacity, not ClickHouse load. Add containers
  with `up -d --scale api=3` (with the prod files and env). The gateway finds every copy by DNS
  and sends new connections to the one with the fewest open. Each process holds one Redis
  subscription for all its sockets and batches live messages (one frame per 100 ms); identical
  live requests share one database query for a second; each process runs at most
  `CLICKHOUSE_READ_CONCURRENCY` (default 8) ClickHouse reads at once and queues the rest.
- **Load testing:** `backend/scripts/loadtest.sh` (see its header) against a test copy of
  ClickHouse (`backend/scripts/test_clickhouse.sh up`), never the live one above ~50 users:
  test reads on the live database starved the recorder once and cost order-book history.
  Results and capacity: `docs/server-load-report.md`.
- **Live sockets:** the `stream` service holds them (one Redis subscription per process); the
  gateway sends `/ws/*` there, new sockets to the copy with the fewest open.
- **Chart refresh:** terminals read the whole window when they open, after a reconnect, when the
  server announces that stored history changed (`data:<exchange>:<symbol>` on Redis, sent after
  a backfill is stored), and every 15 minutes as a safety net; in between only the newest bars.
- **Ingestion:** always exactly one `ingester` per ClickHouse.
- **Research:** runs in worker threads, two at a time per process; scale the `research`
  service if backtests queue up.
- **Storage:** ClickHouse comfortably holds years of this data on one node.

## 8. Adding a market

1. Add it to `BINANCE_SYMBOLS` with its price tick, e.g. `BTCUSDT:0.1,ETHUSDT:0.01` (Binance's
   `PRICE_FILTER.tickSize`; the feed checks it at start and logs a mismatch).
2. Restart the services: the ingester opens trade and depth streams per market; the terminal
   and research pages show a market picker.
3. Optional history for research: `exec ingester python -m app.archive_import --days 30 --symbol ETHUSDT`.

Each market adds its own storage (in proportion to how actively it trades)
and two exchange WebSocket connections. Row sizes come from the tick (ten ticks by default).
