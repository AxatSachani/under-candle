<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="frontend/public/brand/undercandle-logo-stacked-dark-560.png">
    <img src="frontend/public/brand/undercandle-logo-stacked-560.png" alt="Undercandle" width="280">
  </picture>
</p>

<p align="center">
  <strong>Open-source order flow terminal for Bitcoin futures: footprint charts, liquidity heatmap, depth ladder, signals, replay and backtests.</strong>
</p>

<p align="center">
  <a href="https://github.com/AxatSachani/under-candle/actions/workflows/ci.yml"><img src="https://github.com/AxatSachani/under-candle/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/market-BTCUSDT%20perpetual-f7931a" alt="Market: BTCUSDT perpetual">
</p>

Undercandle records every executed trade and the order book of the **Binance USD-M BTCUSDT perpetual** (public market data, no API key) and shows what happens inside each candle: who was aggressive at each price, where liquidity was resting and when one side gave up. It is a self-hosted analytics tool. It never holds exchange keys and never places orders.

![Undercandle home page](docs/images/home.png)

## Features

| | |
|---|---|
| **Footprint chart** | Bid × ask volume at every price row, diagonal and stacked imbalances, candle POC, value area, session volume profile, VWAP bands, naked POCs. |
| **Liquidity heatmap** | Resting order book size over time behind the candles, with walls outlined, pulled walls and big trades drawn as bubbles at their VWAP. |
| **Depth ladder and tape** | Full-depth ladder (top 1,000 levels per side), market depth curve, time and sales with grouped fills. |
| **Order flow signals** | Absorption, exhaustion, trapped traders, sweeps and delta divergence, each with its evidence and no look-ahead. |
| **Replay** | Any past moment rebuilt from stored trades and books, played at 1×–300× or bar by bar. |
| **Research and backtests** | Signal hit rates with confidence intervals, and strategy backtests simulated tick by tick on real trades. |
| **Alerts** | Price crosses, large orders, signals, bar delta and feed outages, delivered only to the account that created them. |
| **Accounts** | Google sign-in, settings, drawings and layouts synced across devices. |

| Footprint terminal | Liquidity map |
|---|---|
| ![Footprint terminal](docs/images/footprint-terminal.png) | ![Liquidity heatmap](docs/images/liquidity-map.png) |

## Quick start

Requirements: Docker with Compose. For development without Docker: Python 3.13 and Node 26.

```bash
git clone https://github.com/AxatSachani/under-candle.git
cd under-candle
cp .env.example .env          # then fill in the values it describes
docker compose up -d --build
```

Open http://localhost:3000. The recorder starts storing live trades and order books right away.

**Signing in.** Create an OAuth web client in Google Cloud console, add `http://localhost:3000/api/v1/auth/google/callback` as an authorized redirect URI and put its ID and secret in `.env` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). Without Google keys you can sign in locally with a one-time link (development only):

```bash
docker compose exec api python -m app.devtools login-link --email you@example.com
```

**Loading history.** Binance publishes each day's trades as checksummed archives. To import the last 30 days for replay and research:

```bash
docker compose exec ingester python -m app.archive_import --days 30
```

- **Notes:**
  - The compose project name is fixed (`order-flow-intelligence1`), so `docker compose` finds the recorded data whatever the folder is called.
  - Caddy serves the app, `/api` and the WebSockets on one origin, so there's no API URL or CORS setting to configure.
  - API docs in development: http://localhost:8000/docs.
- **Run only one ingesting backend per ClickHouse database,** or every trade is stored twice. Extra API processes run with `INGEST_ENABLED=false`.
- **Production deployment, backups, upgrades and scaling:** [deploy/README.md](deploy/README.md).

## Tests

```bash
cd backend && python3.13 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q                                   # unit and API tests, no databases needed
ORDERFLOW_INTEGRATION=1 .venv/bin/python -m pytest -q tests/test_integration_clickhouse.py   # against stored data

cd ../frontend && npm ci
npm test && npm run typecheck && npm run build
npm run e2e                                                     # Playwright, against mocked API responses
```

CI runs on every pull request:
- the backend tests;
- the frontend checks and build;
- dependency audits (`pip-audit`, `npm audit`);
- compose and Caddyfile validation;
- both Docker image builds;
- a secret scan.

## Project structure

```
backend/
  app/          FastAPI API, Binance feed and recorder, signals, research, alerts
  pg/           Postgres migrations (accounts, settings, alerts, saved backtests)
  sql/          ClickHouse schema (trades, rollups, order books)
  scripts/      load test and maintenance scripts
  tests/        unit, API and opt-in integration tests
frontend/
  app/(site)/   public website
  app/terminal/ the terminal (canvas footprint and heatmap)
  app/research/ signal statistics and backtests
  e2e/          Playwright tests with screenshot baselines
  tests/        unit tests
deploy/         Caddyfile, production notes, backup script
docs/           measurements and images
```

## How it works

### Platform: accounts, security, data

- **Accounts:**
  - Sign in with Google: OAuth code flow with PKCE and a sign-in state cookie, and the ID token is verified against Google's keys.
  - Sessions are HttpOnly cookies, and only token hashes are stored.
  - An optional allowlist (`AUTH_ALLOWED_EMAILS`) supports a private beta.
- **Per-user data (Postgres):** terminal settings (synced across devices), drawings, alert rules and fired alerts, and saved backtests. Migrations are in `backend/pg`.
- **Protection:**
  - Every data route and the WebSocket require a session.
  - Writes must come from the app's own origin.
  - Research and public forms are rate limited.
  - The gateway sends security headers.
  - Production refuses unsafe settings.
- **Market data (ClickHouse):**
  - Raw trades (with `agg_trade_id`).
  - Per-minute rollups kept current by materialized views.
  - The exact top-20 book every 500 ms.
  - The full-depth book (a local book built from a snapshot and the diff stream) in $1 rows every 2 s.
  - Each book stream also has 10 s heatmap rollups.
  - `ORDERBOOK_RETENTION_DAYS` limits book history; by default everything is kept.
- **Research performance:**
  - Whole minutes come from rollups.
  - Closed days of built bars come from a signed Redis cache, validated by each day's trade count and volume.
  - A month of 5m bars backtests in about 20–30 s. Measurements: [docs/server-load-report.md](docs/server-load-report.md).

### Footprint terminal

- **Cluster:**
  - Each price row shows bid × ask quantity, coloured by size relative to the candle.
  - Diagonal imbalances (≥ 3:1) are bold, and stacked imbalances (3+ levels) get an edge marker.
  - The candle POC is boxed.
- **Hybrid:** per-level volume bars split into sell and buy, with the level delta printed. The candle's 70% value area is shaded.
- **Row sizes:** $0.10 (exact tick), $0.20, $0.50, $1, $2, $5, $10 and $25, with $10 as the default.
  - Only whole multiples of the market's tick (`BINANCE_PRICE_TICK`, verified at startup) are allowed, so every row spans the same number of ticks.
  - The API rejects other values with a 422.
- **Layout:**
  - A continuous price ladder, an OHLC candle strip per column, and a session volume profile (00:00 UTC to the range end) with POC, VAH and VAL.
  - Panes for bar delta, volume and session CVD.
  - An OHLC legend and a crosshair tooltip.
  - Layers and panes are chosen from the toolbar and saved to the account.
- **Navigation:**
  - Drag to pan; the wheel zooms time around the cursor.
  - ⌘/Ctrl+wheel or a trackpad pinch zooms price, and dragging an axis scales it.
  - Double-click resets the view.
  - Arrow and +/− keys work when the chart has focus.
- **Data loading:** the full history (50/100/200 bars) reloads every 15 s, and the newest two candles every 2 s.

### Order flow

- **Depth ladder:** resting bid and ask quantity at each row from the full-depth book (top 1,000 levels per side), centred on the touch. It sits next to the volume sold and bought there in the current UTC session.
- **Heatmap:**
  - The average resting liquidity per time slice and price row, drawn behind the footprint: bids blue, asks orange.
  - **Brightness** sets which percentile of the visible liquidity shows at full intensity.
- **Live book and walls:** the latest snapshot sits at the right edge of the chart. Rows of at least 3× the average resting row are outlined as walls.
- **Big trades:** aggressive orders of at least N BTC (fills grouped by timestamp and side) are drawn as bubbles at their VWAP.
- **Time and sales:** the newest 300 prints, with large prints highlighted. **Group fills** shows one aggressive order as one line.
- **Feed offline:** periods with no order book for 10 s or more are shaded, so an outage isn't mistaken for a quiet market.

API: `GET /api/v1/orderbook/latest`, `/api/v1/trades/recent`, `/api/v1/trades/large`, `/api/v1/heatmap`, `/api/v1/feed/gaps`, `/api/v1/feed/status`. `WS /ws/market` sends typed `trade`, `book` and `alert` messages.

### Order flow signals

`GET /api/v1/signals` and the chart's **Signals** layer mark five descriptive patterns:
- **A**bsorption: heavy aggressive volume at a new extreme that failed to move price.
- **E**xhaustion: aggression fading into a new extreme.
- **T**rapped traders: stacked imbalances at an extreme, then a close through them.
- **S**weep: a run beyond the 20-candle high or low that closes back inside.
- **D**ivergence: a new extreme against a meaningful opposite delta.

Each signal carries its evidence. Where possible it also carries the resting liquidity behind it, and whether the higher-timeframe order flow agrees. Signals use only data up to their candle, so there's no look-ahead. Signals on the forming candle are marked provisional. The exact rules are in `backend/app/signals.py`.

### Replay, research and alerts

- **Replay:**
  - Pick a time and press **Replay**. The chart, heatmap, signals, tape, ladder and depth then show stored data only up to the replay clock.
  - **Play** advances the clock at 1×–300×, and **Bar** steps one bar at a time.
  - Live alerts keep arriving during a replay.
- **Research** (`/research`):
  - **Signal statistics:** how often price moved the signal's way 1, 3, 5, 10 and 20 bars later, with a 95% Wilson interval and a baseline of all bars.
  - **Strategy backtest:** entries on chosen signals, with stops, targets in R, time exits, fees and slippage. Exits are simulated tick by tick on stored trades.
  - **Results:** confidence intervals, profit factor, drawdown and an equity curve. Every trade links to a replay of it.
  - **Gaps and fills:** data gaps are excluded. Where the order of trades within a millisecond would decide an outcome, the worse one is assumed.
- **Alerts:**
  - **Kinds:** a price cross, a large aggressive order, a signal on bar close, bar delta or a silent feed.
  - **Evaluation and storage:** rules are evaluated by the ingesting backend on live trades and stored in Postgres.
  - **Delivery:** only to the rule owner's open terminal (Redis channel `alerts:<user id>`), as pop-ups with optional sound and desktop notifications, and in the **Alerts** tab.
  - **Setting one:** right-click the chart to set a price alert.

API: `GET /api/v1/research/signal-stats`, `POST /api/v1/research/backtest`, `GET/POST/PUT/DELETE /api/v1/alerts/rules`, `GET /api/v1/alerts/events`.

### Market data and its semantics

- **Market:**
  - Binance USD-M Futures BTCUSDT perpetual (`BINANCE_USDM`; TradingView `BINANCE:BTCUSDT.P`).
  - Every endpoint takes `exchange=`, and `GET /api/v1/markets` lists the recorded markets, so another venue can be added behind the same interface.
- **Aggregate trades:** each one contains `a` (aggregate trade ID), `p` (price), `q` (quantity), `T` (trade time, Unix ms) and `m` (true when the buyer is the maker).
  - `m=true`: the seller is the taker, recorded as aggressive SELL (bid) volume.
  - `m=false`: the buyer is the taker, recorded as aggressive BUY (ask) volume.
- **Gaps:**
  - Sequential trade IDs make gap detection exact. After a reconnect or restart, missed trades are fetched again by ID from `/fapi/v1/aggTrades`, up to `BINANCE_BACKFILL_MAX_HOURS` (default 12).
  - Order books have no history endpoint, so books missed while offline stay missing.
- **Archive import:**
  - Each archive zip is checked against its SHA-256 checksum, and each row goes through the same parser as live trades.
  - Re-running is safe: stored IDs are skipped, and overlaps must match exactly.
  - Imported periods have trades, footprints, signals and backtests, but no order books.
  - 2026-10-28 (trade IDs 3498290467–3499251586) is missing from every Binance source, so backtests exclude it.
- **Storage:** about 1.5 million trades and 67 MB of ClickHouse per day, plus about 150 MB per day of order books.

Provider documentation:
- [Binance USD-M futures WebSocket market streams](https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams)
- [Binance aggregate trades REST endpoint](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List)

## Tech stack

- **Backend:** Python 3.13, FastAPI, aiohttp (Binance WebSocket and REST client), Redis pub/sub for live fan-out.
- **Storage:** ClickHouse for trades and order books, PostgreSQL for accounts and per-user data.
- **Frontend:** Next.js 16, React 19, TypeScript, and Canvas for the footprint and heatmap. The marketing film uses three.js.
- **Gateway:** Caddy (one origin, HTTPS, security headers).
- **Deployment:** Docker Compose. CI runs on GitHub Actions, and Dependabot keeps dependencies current.

## Contributing

Issues and pull requests are welcome.
- **Before you start:** read [CONTRIBUTING.md](CONTRIBUTING.md). Issues labelled [good first issue](https://github.com/AxatSachani/under-candle/labels/good%20first%20issue) are a good place to begin.
- **Security problems:** report them privately as described in [SECURITY.md](SECURITY.md), never in a public issue.
- **Conduct:** everyone follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Disclaimer

Undercandle is an analytics tool for market data. It is not financial advice and makes no forecasts. Signals and backtests describe the past.

## License

[Apache License 2.0](LICENSE). The license does not grant rights to the Undercandle name or logo (section 6).
