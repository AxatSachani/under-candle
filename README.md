# Undercandle

Order-flow terminal for BTC perpetuals (website: https://undercandle.com). Formerly the Order Flow Intelligence platform.

This repository is an analytics platform for executed market trades. It records BTCUSDT perpetual futures trades and order books from Binance USD-M Futures (public market data, no API key), and provides a footprint and order flow terminal, signals, historical replay, a research/backtest page and alerts. It does not place trades.

Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) first. Security problems go through [SECURITY.md](SECURITY.md), never a public issue.

## Quick start

```bash
cp .env.example .env        # then set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
docker compose up -d --build
```

The compose project name is fixed in `docker-compose.yml` (`order-flow-intelligence1`), so every
`docker compose` command finds the recorded data whatever the folder is called; no `-p` needed.

Open http://localhost:3000 and sign in with Google. Register
`http://localhost:3000/api/v1/auth/google/callback` as an authorized redirect URI of the OAuth
web client in Google Cloud console. Without Google keys, a developer can sign in locally with
a one-time link: `docker compose exec api python -m app.devtools login-link --email you@example.com`
(disabled in production). API docs (development only): http://localhost:8000/docs.

The gateway (Caddy) serves the app and `/api` on one origin, so no API URL or CORS setting is
needed. Production deployment, backups and scaling: [deploy/README.md](deploy/README.md).

Run only one ingesting backend per ClickHouse database; two would store every trade twice.
Extra API processes run with `INGEST_ENABLED=false`.

### Tests

```bash
cd backend && .venv312/bin/python -m pytest -q
cd frontend && npm test && npm run typecheck && npm run build
cd frontend && npm run e2e      # Playwright, against mocked API responses
```

CI runs the backend tests, the frontend checks and build, dependency audits (`pip-audit`, `npm audit`), compose and Caddyfile checks, both Docker image builds and a secret scan on every pull request.

## Platform (accounts, security, data)

- **Accounts:** sign in with Google (OAuth code flow with PKCE; ID token verified against Google's keys). Sessions are HttpOnly cookies; only token hashes are stored. Optional allowlist (`AUTH_ALLOWED_EMAILS`) for a private beta.
- **Per-user data (Postgres):** terminal settings (synced across devices), alert rules and fired alerts (delivered only to their owner's live connection), saved backtests. Migrations in `backend/pg`.
- **Protection:** every data route and the WebSocket require a session; writes must come from the app's own origin; per-user research rate limit; security headers from the gateway; production refuses unsafe settings.
- **Market data (ClickHouse):** raw trades (with `agg_trade_id`), per-minute rollups (`footprint_1m`, `bars_1m`) kept current by materialized views, the exact top-20 book every 500 ms and the full-depth book (local book from snapshot + diff stream) in $1 rows every 2 s, each with 10 s heatmap rollups. `ORDERBOOK_RETENTION_DAYS` limits book history (default: keep everything).
- **Research performance:** whole minutes come from rollups and closed days of built bars from a signed Redis cache (validated by each day's trade count and volume, warmed hourly); backtest prices stream in chunks. A month of 5m bars backtests in ~20–30 s.

## Footprint terminal

- **Cluster**: bid × ask quantity at each price row, coloured by size relative to the candle. Diagonal imbalances (≥ 3:1) are bold; stacked imbalances (3+ levels) get an edge marker; the candle POC is boxed.
- **Hybrid**: per-level volume bars split into sell/buy, with the level delta printed; the candle's 70% value area is shaded.
- **Row sizes**: $0.10 (exact tick), $0.20, $0.50, $1, $2, $5, $10 and $25, with $10 as the default. Only whole multiples of the market's tick (`BINANCE_PRICE_TICK`, verified at startup) are allowed, so every row spans the same number of ticks; the API rejects other values with 422, and the UI loads the list from `/api/v1/market/status`.
- **Both**: a continuous price ladder at the selected row size; an OHLC candle strip for each column; a session volume profile covering the whole UTC session (from 00:00 UTC to the range end), with POC/VAH/VAL; last-price marker; per-candle Volume / Delta / CVD / Trades; a crosshair tooltip.
- **Navigation**: drag to pan; wheel zooms time around the cursor; ⌘/Ctrl+wheel or a trackpad pinch zooms price; horizontal scroll pans; drag the price or time axis to scale it; double-click resets (an axis double-click resets that axis); arrow and +/− keys work when the chart has focus.
- **Layout**: the chart, its time axis and the indicator panes (bar delta with delta % of volume, volume, session CVD) fit on one screen; an OHLC legend shows O/H/L/C, change in points and %, volume, delta and trades for the bar under the cursor (else the latest). **Layers** (heatmap, signals, big trades, session VWAP ±1σ/±2σ, naked POCs, book strip, session profile) and **Panes** are chosen from the toolbar and saved to the account.
- **History**: use **Replay** (below) to view any past moment from stored trades; **Back to live** returns to the live view.
- **Data loading**: the full history (50/100/200 bars) loads on change and reloads every 15 s. The newest two candles are fetched every 2 s and merged in. API responses are gzip-compressed.

## Order flow terminal (Phase 3)

- **Depth ladder**: resting bid/ask quantity at each row of the chosen size from the full-depth book (top 1000 levels per side, about ±$130–300), continuous and centred on the touch, next to the volume sold/bought there in the current UTC session.
- **Market depth**: cumulative resting quantity from the touch outward.
- **Heatmap** (toggle): the average resting liquidity per time slice and price row, drawn behind the footprint. It covers only the levels the exchange publishes (Binance: top 20 per side) and only from when book ingestion started.
- **Session CVD**: cumulative ask − bid delta from the session start (00:00 UTC), shown as a pane under the chart; it resets at each session.
- **Time & sales**: the newest 300 prints, with large prints (≥ a chosen size) highlighted. **Group fills** shows fills with the same timestamp and side as one aggressive order.
- **Heatmap colours**: bids are blue and asks are orange. **Brightness** sets which percentile of the visible liquidity shows at full intensity. With the heatmap on, footprint cells are not shaded, so resting liquidity reads as the background.
- **Live book**: the latest snapshot appears at the right edge of the chart, with bids anchored left and asks right. **Walls** (rows ≥ 3× the average resting row) are outlined, also in the ladder.
- **Big trades**: aggressive orders at least N BTC (fills grouped by timestamp and side) are drawn as bubbles at their VWAP.
- **Feed offline**: periods with no order book snapshot for ≥ 10 s are shaded and labelled, so outages are not mistaken for a quiet market.
- Settings (interval, row size, history, view, heatmap, brightness, big-trade size) are remembered in the browser.

API: `GET /api/v1/orderbook/latest`, `GET /api/v1/trades/recent`, `GET /api/v1/trades/large`, `GET /api/v1/heatmap`, `GET /api/v1/feed/gaps`, `GET /api/v1/feed/status`. `WS /ws/market` sends typed `trade` and `book` messages. Order book snapshots are stored in `orderbook_snapshots` (about 150 MB/day); the backend creates it, along with the 10 s heatmap rollups, on startup.

## Order flow signals (Phase 4)

`GET /api/v1/signals` and the chart's **Signals** toggle mark five descriptive patterns:
- **A**bsorption: heavy aggressive volume at a new extreme that failed to move price.
- **E**xhaustion: aggression fading into a new extreme.
- **T**rapped traders: stacked imbalances at an extreme, then a close through them.
- **S**weep: a run beyond the 20-candle high or low that closes back inside.
- **D**ivergence: a new extreme against a meaningful opposite delta.

Each signal carries its evidence. Where possible it also carries the order book liquidity behind it, and whether the higher-timeframe order flow is with or against it. Signals only use data up to their candle (no look-ahead). Signals on the candle still forming are marked provisional. The exact rules are in `backend/app/signals.py`. These are analytics, not trading advice or forecasts.

## Research, replay and alerts (Phase 5)

- **Market**: Binance USD-M Futures BTCUSDT perpetual (`BINANCE_USDM`; TradingView `BINANCE:BTCUSDT.P`). Every API endpoint takes `exchange=`, and `GET /api/v1/markets` lists the recorded markets with their tick, depth and row sizes, so another venue can be added behind the same interface. It uses public market data (no API key): aggregate trades from `wss://fstream.binance.com/market`, top-20 books every 500 ms from `/public`. Its tick is checked against `exchangeInfo` at startup. Binance trade IDs make gaps exact: missed trades are re-fetched by ID from `/fapi/v1/aggTrades` after a reconnect or restart (up to `BINANCE_BACKFILL_MAX_HOURS`, default 12). Re-fetched trades are stored but not replayed to the live stream. Binance stores roughly 150 MB/day. CoinSwitch Futures was recorded until 2026-11-06 and was then dropped: it traded about 1/40 of Binance's volume, had no trade IDs (so gaps could not be detected or backfilled) and an unverified tick.
- **Replay**: pick a time and press **⏵ Replay**. The chart, heatmap, signals, tape, ladder and depth then show stored data only up to the replay clock, as they were at that moment. The forming bar is cut at the clock, and its signals are provisional. **Play** advances the clock at 1×–300×; **⏮ Bar / Bar ⏭** step one bar. The live stream keeps delivering alerts during a replay.
- **Research** (`/research`):
  - **Signal statistics**: for each signal kind and direction, how often price moved the signal's way 1/3/5/10/20 bars later, with a 95% Wilson interval and the mean move. Each is compared against a baseline of all bars.
  - **Strategy backtest**: enter on chosen signals (side, higher-timeframe filter). Stop beyond the signal bar or at a fixed distance, target in R, time exit, fees and slippage. The exits are simulated on the stored trades tick by tick.
  - **Results**: win rate and expectancy with confidence intervals, profit factor, drawdown, breakdowns, an equity curve, and every trade with a link that opens the terminal replaying it.
  - **Gaps and fills**: data gaps are excluded. Wherever the order of trades within a millisecond would decide an outcome, the worse one is assumed.
- **Alerts**: rules for a price cross, a large aggressive order, an order-flow signal on bar close, bar delta, or a silent feed. They are evaluated by the ingesting backend on live trades only, stored in Postgres, and delivered only to the rule owner's open terminal (Redis channel `alerts:<user id>`). Alerts show as pop-ups (with optional sound and desktop notifications) and in the **Alerts** tab. Right-click the chart to set a price alert; armed levels are drawn as amber lines.

API: `GET /api/v1/research/signal-stats`, `POST /api/v1/research/backtest`, `GET/POST/PUT/DELETE /api/v1/alerts/rules`, `GET /api/v1/alerts/events`; `trades/recent?end=` and `orderbook/latest?at=` serve the replay. `WS /ws/market?exchange=` also sends `alert` messages.

## Historical trades import

Binance publishes every day's aggregate trades as a checksummed zip on [data.binance.vision](https://data.binance.vision/?prefix=data/futures/um/daily/aggTrades/BTCUSDT/), usually by the next morning (UTC). To load history for research and replay:

```bash
docker compose exec ingester python -m app.archive_import --days 30
# a specific range: --days 7 --end 2026-11-05
```

- Each zip is verified against its SHA-256 checksum, and each row goes through the same parser as live trades.
- Re-running is safe: IDs that are already stored are skipped, and where the archive overlaps stored trades it must match them exactly (mismatches are reported, stored rows are never changed).
- About 1.5 million trades and ~67 MB of ClickHouse storage per day; roughly a minute per day to import.
- A few days are never published as daily files; the importer then cuts the day out of the monthly archive. If neither has it, the day stays a gap: 2026-10-28 (trade IDs 3498290467–3499251586) is missing from both Binance archives and the REST API only serves the last 2 days, so backtests exclude it.
- Imported trades are not sent to the live stream or to alerts. The archives have no order books, so imported periods have trades, footprints, signals and backtests, but no heatmap, ladder or depth.

## Data semantics

Binance aggregate trades contain `a` (aggregate trade ID), `p` (price), `q` (base quantity), `T` (trade time, Unix milliseconds), and `m` (true when buyer is maker). One aggregate trade is the fills of one taker order at one price.

- `m=true`: seller is taker, so classify as aggressive SELL / BID volume.
- `m=false`: buyer is taker, so classify as aggressive BUY / ASK volume.

This is executed-trade data, not candle-direction inference or resting order-book liquidity. The ID is also stored as the `agg_trade_id` column. Sequential trade IDs allow exact gap detection and recovery (duplicates are dropped by ID), and the $0.10 tick is verified against `exchangeInfo`. Order books have no history endpoint, so snapshots missed while offline stay missing.

## Services

- FastAPI and aiohttp WebSocket/REST client
- Redis Pub/Sub live fanout
- ClickHouse append-only raw trade store
- Next.js, TypeScript, and Canvas footprint terminal
- PostgreSQL for accounts, sessions and per-user data (settings, drawings, alert rules and events, saved backtests)
- Caddy gateway: one origin for the app, the API and the WebSockets, with security headers
- Docker Compose deployment configuration

Order execution is outside the project scope: the platform never holds exchange keys and never places orders.

## Provider documentation

- [Binance USD-M futures WebSocket market streams](https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams)
- [Binance aggregate trades REST endpoint](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List)

## License

[Apache License 2.0](LICENSE). The license does not grant rights to the Undercandle name or logo (section 6).
