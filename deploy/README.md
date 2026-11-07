# Deploying Order Flow Intelligence

One server runs the whole stack with Docker Compose: a Caddy gateway (HTTPS), the
FastAPI backend (ingestion, API, alerts), the Next.js frontend, Postgres (accounts and
per-user data), ClickHouse (market data) and Redis (live fan-out, caches, rate limits).

```
Internet ──443──► Caddy ──/api, /ws──► backend ──► ClickHouse · Postgres · Redis
                        └────other────► frontend           ▲
                                     Binance public market data (no API key)
```

## 1. Server

- Linux with Docker Engine and the Compose plugin (v2.24+).
- 4 vCPU, 8 GB RAM, and SSD storage: trades take ~67 MB/day; the full-depth order book
  ~80–150 MB/day plus the top-20 history. Size the disk for the history you keep
  (`ORDERBOOK_RETENTION_DAYS`).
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
CACHE_SIGNING_KEY=<long random>
AUTH_ALLOWED_EMAILS=          # optional beta allowlist: emails and/or @domains
ORDERBOOK_RETENTION_DAYS=0    # 0 keeps everything
```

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
  exec backend python -m app.archive_import --days 30
```

## 5. Operations

- **Health:** `/healthz` (process up) and `/readyz` (Postgres, Redis, ClickHouse). Point an
  uptime monitor at `/readyz`.
- **Logs:** `docker compose logs -f backend` (rotated: 5 × 20 MB per service). Research
  requests log their stage timings; the feed logs reconnects, backfills and book resyncs.
- **Backups:** `deploy/backup.sh` dumps Postgres (accounts, settings, alerts, saved runs)
  to `backups/` and keeps 14 days; run it daily from cron and copy `backups/` off the
  server. Trades can be rebuilt from Binance's archives; to keep the order book history,
  also snapshot the `clickhouse_data` volume (stop the stack or use ClickHouse `BACKUP`).
- **Upgrades:** `git pull`, then the `up -d --build` command above. Postgres migrations
  (`backend/pg`) and ClickHouse schema files (`backend/sql`) apply at startup; never edit
  an applied Postgres migration, add a new one.
- **Restarts:** the feed resumes from the last stored trade and re-fetches missed trades by
  ID (up to `BINANCE_BACKFILL_MAX_HOURS`); order books missed while down stay missing.

## 6. Security model

- Google OAuth code flow with PKCE, state and nonce; the ID token is verified against
  Google's keys. Sessions are random 256-bit tokens in HttpOnly, Secure, SameSite=Lax
  cookies; only SHA-256 hashes are stored. Every data route and the WebSocket require a
  session; state-changing requests must come from `PUBLIC_URL`'s origin.
- Only the gateway is published. Databases have no host ports in production.
- Caddy sets HSTS (via HTTPS), CSP, frame denial and other security headers.
- Per-user limits: research requests per minute, alert rules, saved runs, settings size.
- The platform is analytics only: it never holds exchange keys and never places orders.

## 7. Scaling

One backend ingests (`INGEST_ENABLED=true`); there must be exactly one ingester per
ClickHouse. More API capacity: run extra backend containers with `INGEST_ENABLED=false`
behind the gateway (add them to `reverse_proxy`), sharing Postgres, Redis and ClickHouse,
with the same `CACHE_SIGNING_KEY`. Research jobs run in worker threads, two at a time per
process. ClickHouse comfortably holds years of this data on one node.
