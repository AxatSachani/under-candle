# Order Flow Intelligence Platform

This repository is an analytics platform for executed market trades. It currently ingests CoinSwitch Futures BTCUSDT public trade data and displays an initial footprint chart. It does not place trades.

The authoritative scope, architecture, roadmap, current implementation status, and phase completion criteria are in [PROJECT_HANDOFF.md](PROJECT_HANDOFF.md). The original five-phase sequence is preserved there. Work must finish and verify all Phase 2 footprint calculations before Phase 3 begins.

## Quick start

```bash
cp .env.example .env
docker compose up --build
```

Frontend: http://localhost:3000 · API docs: http://localhost:8000/docs

### Without Docker

Needs Redis (`brew install redis`) and ClickHouse on `localhost:8123` (`brew install --cask clickhouse`, then load `backend/sql/001_market_data.sql`).

```bash
# Backend (Python 3.12)
cd backend
python3.12 -m venv .venv312 && .venv312/bin/pip install -r requirements-dev.txt
REDIS_URL=redis://localhost:6379/0 CLICKHOUSE_HOST=localhost COINSWITCH_WS_URL=wss://ws.coinswitch.co/ \
  .venv312/bin/uvicorn app.main:app --port 8000

# Frontend
cd frontend
npm ci
NEXT_PUBLIC_API_URL=http://localhost:8000 npm run dev
```

Run only one ingesting backend per ClickHouse database; two would store every trade twice. A second, read-only backend can run with `INGEST_ENABLED=false`. `CORS_ORIGINS` (comma-separated) sets the browser origins allowed to call the API; the default is `http://localhost:3000`.

### Tests

```bash
cd backend && .venv312/bin/python -m pytest -q
cd frontend && npm test && npm run typecheck && npm run build
```

## Footprint terminal

- **Cluster**: bid × ask quantity at each price row, coloured by size relative to the candle. Diagonal imbalances (≥ 3:1) are bold; stacked imbalances (3+ levels) get an edge marker; the candle POC is boxed.
- **Hybrid**: per-level volume bars split into sell/buy, with the level delta printed; the candle's 70% value area is shaded.
- **Row sizes**: $0.10 (exact tick), $0.20, $0.50, $1, $2, $5, $10 and $25, with $1 as the default. Only whole multiples of `PRICE_TICK` are allowed, so every row spans the same number of ticks; the API rejects other values with 422, and the UI loads the list from `/api/v1/market/status`.
- **Both**: a continuous price ladder at the selected row size; an OHLC candle strip for each column; a session volume profile covering the whole UTC session (from 00:00 UTC to the range end), with POC/VAH/VAL; last-price marker; per-candle Volume / Delta / CVD / Trades; a crosshair tooltip.
- **Navigation**: drag to pan, wheel for price, Shift+wheel for time, ⌘/Ctrl+wheel for row zoom, Alt+wheel for candle width, double-click to follow the latest price.
- **History**: pick an end time and Load to rebuild any past range from stored trades (no polling); **Live** returns to the live view.
- **Data loading**: the full history (50/100/200 bars) loads on change and reloads every 15 s. The newest two candles are fetched every 2 s and merged in. API responses are gzip-compressed.

## Order flow terminal (Phase 3)

- **Depth ladder**: resting bid/ask quantity from the latest order book snapshot at each row, next to the volume sold/bought there in the current UTC session.
- **Market depth**: cumulative resting quantity from the touch outward.
- **Heatmap** (toggle): the average resting liquidity per time slice and price row, drawn behind the footprint. It covers only the levels CoinSwitch publishes (top 25 per side, about ±$8) and only from when book ingestion started.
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

Each signal carries its evidence. Where possible it also carries the order book liquidity behind it, and whether the higher-timeframe order flow is with or against it. Signals only use data up to their candle (no look-ahead). Signals on the candle still forming are marked provisional. The exact rules are in `backend/app/signals.py` and `PROJECT_HANDOFF.md`. These are analytics, not trading advice or forecasts.

## Data semantics

CoinSwitch's documented futures trade payload contains `E` (Unix milliseconds), `p` (price), `q` (base quantity), `s` (symbol), `e` (exchange), and `m` (true when buyer is maker).

- `m=true`: seller is taker, so classify as aggressive SELL / BID volume.
- `m=false`: buyer is taker, so classify as aggressive BUY / ASK volume.

This is executed-trade data, not candle-direction inference or resting order-book liquidity. The documented payload has no stable trade ID or sequence number, so the current pipeline does not claim exactly-once ingestion or gap-free reconnect recovery. `PRICE_TICK=0.1` is a development default; verify instrument metadata before relying on tick-size-dependent calculations.

## Services

- FastAPI and Python Socket.IO async client
- Redis Pub/Sub live fanout
- ClickHouse append-only raw trade store
- Next.js, TypeScript, and Canvas footprint terminal
- Docker Compose deployment configuration

PostgreSQL and order execution are outside the project scope.

## Provider documentation

- [CoinSwitch WebSocket connection](https://api-trading.coinswitch.co/futures/websockets/connection)
- [CoinSwitch trades stream](https://api-trading.coinswitch.co/futures/websockets/trades)
- [CoinSwitch order book](https://api-trading.coinswitch.co/futures/websockets/order-book)
- [CoinSwitch recent trades reference](https://api-trading.coinswitch.co/futures/reference/get-trades)
