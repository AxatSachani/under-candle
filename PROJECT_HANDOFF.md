# Order Flow Intelligence Platform — Master Project Handoff

## 1. Role and objective

Act as the senior backend, frontend, data-engineering, and performance engineer responsible for completing this project. Work in the existing local repository, inspect the actual tree and Git status before editing, and never overwrite uncommitted user changes. Be critical of existing implementations; distinguish source-inspected behavior from behavior verified with running services or live exchange data.

Build an independent platform for analyzing executed market trades. The initial market was CoinSwitch Futures BTCUSDT perpetual (`EXCHANGE_2`); since 2026-11-06 the only market is Binance USD-M Futures BTCUSDT perpetual (`BINANCE_USDM`, see 6.5). The platform is for analytics and order-flow visualization; it must not place or automate trades.

**Phase sequencing is mandatory:** finish and verify the complete original Phase 2 scope before starting Phase 3. Do not implement Phase 3, 4, or 5 features while completing Phase 2. The Hybrid and Cluster tabs, aggregation selector, renderer work, and footprint calculations are parts of Phase 2, not its full definition.

## 2. Repository

- GitHub: https://github.com/AxatSachani/order-flow-intelligence
- Owner: `AxatSachani`
- Repository: `order-flow-intelligence` (private)
- Default branch: `main`

Local working copy: `~/Projects/personal/order-flow-intelligence` (the only Git checkout; branch `codex/phase-2-footprint-engine`). The sibling folders `order-flow-intelligence 1`, `order-flow-intelligence 2`, and `order-flow-intelligence.zip` are non-Git snapshots of older code. Do not work in them or copy from them.

Inspect `git status`, branch, and current code before changes. Keep `main` untouched during development. Use a separate development branch for implementation work and do not overwrite uncommitted changes. A Phase 2 implementation should be committed only after its completion criteria are actually met; never claim a commit or verification that did not happen.

## 3. Agreed technology and architecture

Backend: Python 3.12, FastAPI, Python Socket.IO async client, Redis Pub/Sub, ClickHouse, and Uvicorn.

Frontend: Next.js 14, React 18, TypeScript, and HTML Canvas.

Infrastructure: Redis, ClickHouse, and Docker Compose. For development and verification, prefer running without Docker where possible. Use local Redis and ClickHouse if available; otherwise identify the missing dependency and give the exact setup needed.

Target data flow:

```text
Market data provider (CoinSwitch first; Binance from Phase 5, now the only provider)
  → provider adapter and trade normalization
  → Redis Pub/Sub live fanout
  → append-only ClickHouse raw trade storage
  → footprint/research APIs and isolated analytics engines
  → Next.js visualization and alerts/research interfaces
```

Keep providers behind an adapter boundary so CoinSwitch is the initial provider and Binance can be added in Phase 5 without coupling provider-specific payload logic to the footprint engine or UI. Keep trading analytics separate from UI. There is no order execution engine in this project's scope.

Raw trade integrity is required throughout all phases. Preserve original event and receipt timestamps, provider/exchange, symbol, exact source price and quantity, quote quantity where available, aggressor side, buyer-is-maker flag where available, and original payload. Do not round or mutate raw trade values to suit display aggregation. Apply display grouping at calculation/query time. All trading calculations must be deterministic and typed; validate inputs and document data assumptions.

## 4. CoinSwitch feed details (historical: the provider was removed on 2026-11-06)

Official documentation:

- https://api-trading.coinswitch.co/futures/websockets/connection
- https://api-trading.coinswitch.co/futures/websockets/trades

Connection settings:

- WebSocket URL: `wss://ws.coinswitch.co/`
- Socket.IO v4, namespace `/exchange_2`
- Socket path: `/pro/realtime-rates-socket/futures/exchange_2`
- Event: `FETCH_TRADES_CS_PRO`
- Subscription: `{"event":"subscribe","pair":"BTCUSDT"}`

Example payload: `{"E":1793808505579,"p":80512,"q":0.004,"e":"EXCHANGE_2","s":"BTCUSDT","m":false}`

- `E`: Unix event timestamp in milliseconds
- `p`: trade price
- `q`: base quantity
- `e`: exchange
- `s`: symbol
- `m`: buyer-is-maker flag
- `m=true`: aggressive SELL, counted as BID volume
- `m=false`: aggressive BUY, counted as ASK volume

The provider may send individual trade objects instead of wrapping them in a `data` array; ingestion must support both. Do not substitute simulated data for live verification. The documented payload has no stable trade ID or sequence number. Do not claim exactly-once ingestion, gap-free recovery, or complete backfill without a reliable mechanism. REST recent-trades access is documented as signed/authenticated and rate-limited; backfill is not currently wired in.

## 5. Original five-phase roadmap

Treat this roadmap as the authoritative product scope and sequence. Current status is listed separately below; a feature appearing here does not mean it is implemented.

### Phase 1 — Market Data Foundation

- CoinSwitch market data ingestion
- Raw tick/trade storage
- Redis live data feed
- Initial trading terminal

### Phase 2 — Footprint Engine

- Exact tick aggregation
- Historical footprint reconstruction
- Diagonal imbalance
- Stacked imbalance
- POC (Point of Control)
- VAH / VAL (Value Area High / Low)
- Session volume profile

### Phase 3 — Professional Trading UI

- Bid/ask footprint ladder
- Zoomable chart
- Heatmap
- Cumulative Volume Delta (CVD)
- Time and sales tape
- Market depth visualization

### Phase 4 — Order Flow Intelligence

- Absorption detection
- Exhaustion detection
- Trapped trader detection
- Liquidity sweeps
- Delta divergence
- Multi-timeframe confirmation

### Phase 5 — Research & Alerts

- Historical market replay
- Strategy backtesting
- Alerts
- Performance statistics
- Binance data-provider adapter

## 6. Current implementation status (as of 2026-11-06)

There are two layers of code. Keep them apart when reporting status.

### 6.1 Committed baseline: `main` and branch base, commit `49d6cb7` ("first commit")

- **Phase 1 is implemented in source.** It includes the CoinSwitch provider module, trade model and normalization, FastAPI, Redis Pub/Sub, ClickHouse raw-trade storage, the market WebSocket, and the initial Next.js terminal. The user confirmed real ingestion and persistence earlier, but that is historical evidence. Recheck the current environment before reporting live status.
- **Phase 2 has only initial visualization in the committed code.** It has Hybrid and Cluster tabs and an aggregation selector. It does not have diagonal or stacked imbalance, VAH/VAL, sessions, or historical ranges. Known defects in the committed code:
  - The frontend offers `0.25–25` but the backend accepts only `0.5/1/2/5`.
  - The default is `$1.00` in the UI but `$0.50` in the backend and README.
  - Canvas height is `levelCount * 20` across up to 10,000 levels.
  - Price buckets use float `floor`.
  - Errors are returned as HTTP 200 with an error body.
  - A request for 24 candles reportedly returned 49 bars.

### 6.2 Uncommitted working tree on `codex/phase-2-footprint-engine` (not yet committed, not live-verified)

Modified: `README.md`, `backend/app/api.py`, `docker-compose.yml`, `frontend/Dockerfile`, `frontend/app/globals.css`, `frontend/app/page.tsx`, `frontend/tsconfig.json`.
New: `backend/app/footprint.py`, `backend/tests/{test_api,test_coinswitch,test_footprint}.py`, `backend/requirements-dev.txt`, `frontend/app/components/footprint-canvas.tsx`, `frontend/app/components/footprint-types.ts`, `frontend/package-lock.json`, `frontend/next-env.d.ts`, `.dockerignore` files, and this handoff.

From source inspection, this work appears to address:

- **Aggregation options:** the allowed row sizes come from `footprint.supported_aggregations(PRICE_TICK)`. It keeps only candidates that are whole multiples of the tick; with the $0.10 tick these are `0.10, 0.20, 0.50, 1, 2, 5, 10, 25`. The default is `1.00`. `/api/v1/market/status` publishes the list and the UI reads it from there, so the two cannot drift.
- **Price buckets:** use integer units (Decimal × 1e8) with floor division, which is correct for negative prices.
- **Validation:** invalid aggregation, interval, range, ratio, and session timezone return HTTP 422.
- **Candle window:** `resolve_range` produces `candles` aligned bars that include the current bar. Optional `start`/`end` enables historical reconstruction, capped at 2,000 bars.
- **Diagonal imbalance:** ask(P) vs bid(P−step) for buys and bid(P) vs ask(P+step) for sells. The default ratio is 3.
- **Stacked imbalance:** runs of at least 3 levels by default.
- **POC, value area, sessions:** POC, VAH/VAL at 70% by default, and session profiles are implemented in `footprint.py`.
- **Renderer:** the viewport is bounded to 24 candles × 34 price levels, scrolled with the mouse wheel. DPR is capped at 2, redraws use requestAnimationFrame, and a ResizeObserver handles resizing.

Checks run on 2026-11-05 against this working tree:

- `backend/.venv312/bin/python -m pytest -q` (Python 3.12.11): **23 passed**. The 8 integration tests are skipped unless opted in.
- `ORDERFLOW_INTEGRATION=1 CLICKHOUSE_HOST=localhost pytest tests/test_integration_clickhouse.py`: **8 passed** against real stored trades, read-only. For all 7 row sizes, bid/ask totals, delta, trade count, high/low and floor-bucket membership match raw SQL exactly. The session-profile volume matches the raw session sum.
- `npm test` in `frontend/` (Node built-in runner, pure data helpers): **8 passed**.
- `npx tsc --noEmit` in `frontend/`: **exit 0**. `next build`: **succeeds** (about 17 s; 95 kB first-load JS).
- **Live feed, receive-only** (`CoinSwitchFeed` against the real exchange with in-memory storage, 45 s): 1 connect and 117 real trades received and accepted. There were 0 rejected trades and 0 errors. The aggressor side matched `m` on every trade, and the median event→receive lag was 48 ms.

Phase 2 closure work (2026-11-05):

- **Session profile:** profiles now cover each whole session touched by the bars, from session start (UTC 00:00 by default) to the range end. They come from a price-only ClickHouse query, not only from the loaded bars. The response adds `covered_end` and `complete`. `sessions=false` skips them; the 2 s live poll uses this.
- **Historical reconstruction:** the UI takes an end time and loads N bars from stored trades via `start`/`end`, with no polling while viewing history.
- **Bucketing:** the SQL now floors negative remainders, matching Python's `bucket_price_units`. It was previously truncating toward zero, which only matters for negative prices.
- **Ingestion reliability:**
  - Redis publish failures are counted and logged, and never block ClickHouse persistence.
  - Insert retries use exponential backoff and log every failure.
  - On shutdown, after 5 failed attempts, unpersisted trades are reported as `unpersisted_on_shutdown` and logged as an error, so shutdown no longer blocks forever.
  - Invalid trades are counted as `rejected` and logged. A string `"false"` for `m` was previously coerced to `True`, which misclassified the side; `m` must now be a boolean or 0/1.
  - Storage errors per trade are logged and counted.
  - `feed.stop()` no longer raises `CancelledError` after the run task is cancelled. Before this fix, app shutdown skipped `storage.close()`, so queued trades were never flushed.
- **Health:** `GET /api/v1/feed/status` returns connection state, connect/disconnect counts, received/accepted/rejected/errors, queue depth, inserted, insert/publish failures and the last errors. It states `exactly_once: false` and `gap_recovery: false`.

Footprint terminal rework (2026-11-05, browser-checked against real stored CoinSwitch trades):

- **Price ladder:** the old renderer showed only the 34 highest *observed* prices, so most candles were off-screen and empty price levels were collapsed. The new renderer uses a continuous price ladder at the selected row size, centred on the last price, with pan and zoom. Only the visible rows and candles are drawn.
- **Backend:** the API adds per-candle `open/high/low/close/trades` from exact raw prices, and gzip (24 bars at $1: 1.37 MB → 99 KB). CORS origins are now configurable (`CORS_ORIGINS`). The `/ws/market` handler now exits when the client disconnects; before this, a reload or shutdown hung on open sockets.
- **UI:** a bid × ask Cluster view, a volume/delta Hybrid view, the OHLC strip, a UTC-day profile with POC/VAH/VAL, a Volume/Delta/CVD/Trades table, and a crosshair tooltip. The full history reloads every 15 s, and the newest 2 bars are polled every 2 s (about 6 KB, about 70 ms).
- **Measured in Chrome (production build, 1890×667 CSS px, DPR 2):** the backing store stays at 3780×1334 in all cases. 100 bars at $1: redraws keep up with 60 fps, about 30 MB JS heap. 200 bars at $0.25: still 60 fps, about 97 MB heap.
- **API latency (gzip):** 200 bars at $0.25 takes about 1.8 s / 536 KB. 200 bars at $25 takes about 0.13 s / 32 KB.
- **$0.25 row size removed (user decision, 2026-11-05):** on a $0.10 tick, $0.25 rows alternate 3 and 2 ticks. Measured on 167,961 stored trades, the 3-tick rows held 65% of the volume and the 2-tick rows 35%, which biases POC and diagonal imbalance. It was replaced by $0.10 (the exact tick) and $0.20. Any non-multiple of the tick returns HTTP 422. Performance figures above that mention $0.25 were measured before the change. $0.10 at 100 bars takes about 2.1 s / 655 KB gzipped.
- **Scope note:** the pan/zoom chart and the CVD row overlap the Phase 3 list. They were added at the user's request, so the chart would be readable.

Still not done, or not verified, for this working tree:

- **Python version:** the old `backend/.venv` (Python 3.14.3) still exists. Use `.venv312`.
- **Frontend tests:** there are no component or DOM tests for the canvas; only the pure data helpers are tested.
- **End-to-end persistence:** persistence from *this* code (feed → Redis → ClickHouse with ingestion on) has not been run live. The old Phase 1 Docker stack (`order-flow-intelligence1-backend-1`) still owns ingestion on ports 8000/3000. It must be stopped before this backend ingests, or every trade is stored twice. The receive path is live-verified, and the storage path is unit-tested with fakes.
- **Reconnect gaps:** these are inherent. The feed has no trade IDs or sequence numbers and REST backfill is not wired in, so trades during a disconnect are lost. They are counted (`disconnects`), not recovered.
- **Small known issues:**
  - Open/close ties within the same millisecond have no documented order.
  - Each API request opens its own ClickHouse client.
  - aiohttp logs "Unclosed client session" when the feed is cancelled.
- **Tick size:** `PRICE_TICK=0.1` is not verified through CoinSwitch's authenticated `instrument_info` endpoint. The data supports it: none of 167,961 stored trades has a second decimal place. The row-size list depends on this value, so re-check it when an API key is available.
- **Commit:** nothing has been committed yet.

### 6.3 Phase 3 — in progress on `codex/phase-3-trading-ui` (2026-11-06, uncommitted)

Phase 2 is committed: `5ffae68`, plus `040345a` for row sizes as tick multiples.

**Order book feed (probed live, receive-only, then ingested):**
- **Format:** `FETCH_ORDER_BOOK_CS_PRO` is public and sends full snapshots, not diffs, about 5 per second. Each has 25 levels per side and no sequence IDs.
- **Payload shape:** top-level `timestamp/bids/asks/s`; the docs show a `data` wrapper, and both shapes are accepted.
- **Quality:** over 297 probed snapshots, 0 were crossed and every one was sorted correctly. The spread was $0.10, which independently confirms the tick.
- **Coverage:** 25 levels span only about ±$8 around the price.

**Implemented:**
- **Book ingestion:** the feed subscribes to trades and books on one socket. Snapshots are validated: sorted, positive, not crossed, right symbol, not older than the last one. Invalid ones are counted as rejected or out of order. They are stored in `orderbook_snapshots` (exact Decimal arrays plus a ZSTD raw payload; `sql/002_orderbook.sql`) and published to Redis `book:EXCHANGE_2:BTCUSDT`.
- **Queues:** books use a bounded queue that drops and counts when full. Trades are never dropped.
- **Startup migrations:** startup applies `backend/sql/*.sql`; every statement is `CREATE ... IF NOT EXISTS`.
- **Bug found live and fixed:** both writers shared one ClickHouse client, and concurrent inserts failed with "concurrent queries within the same session". Each writer now owns its client; a regression test was added, and a 60 s live run had 0 insert failures.
- **API:**
  - `GET /api/v1/orderbook/latest`
  - `GET /api/v1/trades/recent`
  - `GET /api/v1/heatmap`: mean resting quantity per time slice × price row, with absent levels counted as 0
  - per-bar `session_cvd` and `session_start` in the footprint response
  - typed `/ws/market` messages: `trade` and `book`
- **UI (Phase 3 roadmap):**
  - **Bid/ask footprint ladder:** resting bid/ask from the live book plus session sold/bought at each row.
  - **Zoomable chart:** delivered in Phase 2.
  - **Heatmap:** resting-liquidity overlay, toggleable, refreshed live every 2 s.
  - **CVD:** session-anchored pane that breaks at session resets.
  - **Time & sales:** REST seed plus live prints de-duplicated against it, with a large-print threshold.
  - **Market depth:** cumulative depth chart.

**Verified:**
- 37 backend unit tests.
- 13 integration tests against real stored data: the heatmap matches a recomputation from raw snapshots exactly at $0.10, $1 and $5; session CVD matches the raw delta from session start for every bar.
- 16 frontend data tests, the TypeScript check and the production build (99.9 kB first-load JS).
- Live: 1,424 trades and 2,545 books received and inserted, with 0 failures, 0 drops and 0 disconnects.
- Chrome with the heatmap on: rendering keeps up with the 60 fps refresh (p95 42 ms per two frames), 59 MB heap, bounded canvas, no console errors.

**CoinSwitch removed (2026-11-06, user decision):**
- **Why:** over the same 2.9 hours Binance traded $4,211M against CoinSwitch's $103M (41×), with 12,956 fills of 1 BTC or more against 69. CoinSwitch also had no trade IDs (no exact gap detection or backfill) and an unverified tick. Minute closes differed by a median of $3.50 (max $39.10).
- **Removed:** `providers/coinswitch.py`, `tests/test_coinswitch.py`, the `EXCHANGE`, `PRICE_TICK`, `COINSWITCH_*` and `BINANCE_ENABLED` settings, and the `python-socketio` dependency. The book checks moved into `tests/test_validation.py`. The market API stays multi-market, so another venue can be added behind the same interface.
- **Frontend:** Binance is the default. Saved settings or links that name `EXCHANGE_2` fall back to Binance. The market selector shows only when more than one market is recorded.
- **Stored data:** all `EXCHANGE_2` rows (trades, books, both 10 s rollups) and the two `*_backup_dup_20261106` tables were deleted on 2026-11-06 at the user's request; the rollups were re-checked against the raw Binance snapshots afterwards. The old `phase2verify` and `order-flow-intelligence` Docker stacks (containers, volumes, images) were removed on 2026-11-07; only `order-flow-intelligence1` remains.

**Limits and open items:**
- **Heatmap depth:** it only covers the published 25 levels (about ±$8) and only starts from when book ingestion began. Earlier candles have no heatmap.
- **Book storage:** about 340 B per snapshot compressed, roughly 150 MB/day or 4.4 GB/month. There is no TTL; retention is a user decision.
- **Heatmap payload:** heavy at fine settings. 1m × 200 bars at $0.10 is projected at about 3 MB gzipped once a full window of book data exists; measured today with 9 minutes of data it was 106 KB / 0.38 s.
- **Component tests:** there are none yet for the new React components; only the pure data helpers are unit-tested.
- **Long runs:** only short live runs (minutes) have been observed.

**UX review round (2026-11-06), done from a user's point of view in Chrome:**
- **Heatmap made readable:**
  - Separate scales for bids (blue) and asks (orange).
  - Intensity is relative to a percentile of visible cells, with a Brightness slider (99.5th–80th), so one huge order no longer washes out the rest.
  - Cell shading is off in heatmap mode, and numbers get a dark outline.
  - A live-book strip next to the candles updates about 5 times a second.
- **Liquidity walls:** rows at least 3× the average resting row are outlined in the ladder and the live book. The earlier median rule flagged half the book, because most levels hold 0.001 BTC.
- **Feed outages:** `GET /api/v1/feed/gaps` detects silences of 10 s or more in the ~5/s book stream. The chart shades them and joins brief reconnects into one labelled block, e.g. "FEED OFFLINE · 8h 37m in 41 outages".
- **Large aggressive orders:** `GET /api/v1/trades/large` returns fills grouped by timestamp and side, with VWAP, range and fill count. They are drawn as bubbles with a "Big trades ≥ N BTC" control, and the tape gets a "Group fills" mode.
- **Live price:** the price line follows the trade stream instead of the 2 s-polled candle close.
- **Saved settings:** interval, row size, history, view, heatmap, brightness and big-trade size persist in localStorage.
- **Performance:**
  - A 10 s order-book rollup (`sql/003_orderbook_rollup.sql`) uses materialized views, plus a one-time backfill at startup before ingestion starts.
  - Heatmap averages are computed in ClickHouse with `roundBankers`, which matches Python's half-even rounding.
  - The footprint builds each price level once.
  - The full refresh runs every 60 s; the live poll every 2 s.
  - Through Docker: heatmap 15m × 100 went from 2.5 s to 0.36 s, and the footprint 15m × 100 to about 1.1–1.4 s.
  - The UI shows the footprint before the heatmap arrives.
- **Tests:** 43 backend unit tests and 18 integration tests against real data, covering: rollup = raw scan; heatmap = raw recomputation; large orders = raw grouping; gaps = raw stream silences; session CVD. 22 frontend data tests.

**Incidents found during the review:**
- **Duplicate ingestion, 2026-11-06 03:45:08–04:59:05 UTC:** the Docker backend (built from this repo) and a manually started local uvicorn both ingested into the same ClickHouse. 5,918 trades (11,836 rows) and the book snapshots in that window are stored twice.
  - Volume, delta, CVD and profiles for that window are doubled.
  - Heatmap averages are unaffected, because quantities and snapshot counts both doubled.
  - It was stopped by shutting down the local backend; the Docker stack is now the only ingester.
  - **Cleaned up with user approval (2026-11-06):** 674 trade pairs and 1,346 book pairs had identical `received_at`, so "delete the later copy" would have removed both copies. Instead, the window (03:40–05:10 UTC) was replaced by a verified de-duplicated copy that keeps the first-received row of each identical group: trades went from 13,288 to 7,370 rows, books from 49,523 to 27,173. The 10 s rollups for the window were rebuilt from the corrected raw data.
  - **Result:** 0 duplicates remain in either table, rollup snapshots equal raw snapshots, and all integration tests pass.
  - **Undo:** the original rows are kept in `orderflow.trades_backup_dup_20261106` and `orderflow.orderbook_snapshots_backup_dup_20261106`.
- **Mac sleep:** the host machine slept from about 19:00 to 03:00 UTC, so the feed was mostly offline (8h 37m in 41 outages). Continuous data needs an always-on host or sleep disabled.

**Deployment:** everything runs from Docker compose project `order-flow-intelligence1`, built from this repo: frontend :3000, backend :8000, ClickHouse :8123, Redis. The name is pinned in `docker-compose.yml` (since 2026-11-23), so no `-p` flag is needed. Rebuild a service with `docker compose up -d --build --no-deps <service>`. Run only one ingesting backend per ClickHouse.

### 6.4 Phase 4 — Order Flow Intelligence (branch `codex/phase-4-intelligence`, 2026-11-06)

Phase 3 is committed as `43885ec`. Phase 4 signals are **descriptive analytics, not forecasts or trade advice**. Measuring how often they are followed by a move is Phase 5 (backtesting and statistics) and has not been done.

**Rules** (`backend/app/signals.py`; defaults in `SignalParameters`):
- **Eligibility:** a candle is analysed only if it has ≥ 3 price rows, ≥ 5 traded candles in its 20-candle lookback, and volume ≥ 50% of that lookback's median.
- **Absorption:** in the 25% of the range at an extreme, the busiest aggressive row is ≥ 2.5× the candle's mean row volume, with ≥ 60% of the row on the aggressive side. The candle closes ≥ 40% of its range away from that extreme, and the extreme is a new 10-candle low (bullish) or high (bearish).
- **Exhaustion:** at a new 10-candle extreme, the extreme row's aggressive volume is ≤ 10% of the candle's busiest row, and it declines across the last 3 rows into the extreme.
- **Trapped traders:** a stacked-imbalance zone (3+ rows) sits in the outer half of a candle's range, and within the next 3 candles price closes through it. Reported on the first such close, with the origin candle.
- **Liquidity sweep:** the candle runs beyond the 20-candle high or low, then closes back inside.
- **Delta divergence:** a new 20-candle high with delta ≤ −10% of the candle's volume (low: ≥ +10%). Also flags whether session CVD diverges against the prior extreme (same session only).
- **Cooldown:** the same kind and direction is not repeated within 3 candles.
- **Multi-timeframe:** 1m→5m, 3m→15m, 5m→15m, 15m→1h, 30m→1h. The flow is classed as "with" or "against" the signal, using the last *completed* higher bar and the current higher bar *before* the signal candle. The signal candle is excluded: an earlier version included it, which let divergences confirm themselves.
- **Book evidence:** for absorption and sweeps, the resting quantity at the level from the 10 s rollups, and whether it was a wall (≥ 3× the mean row), where book data exists.

**Properties, all tested:**
- No look-ahead: a property test on 120 random candles shows detection on any prefix equals the full run.
- Signals on closed candles are identical whatever window is requested; this is checked on real data with 20 vs 60 candles.
- Evidence equals the footprint rows, delta and high/low exactly, on real data.
- Signals on the candle still forming are marked `provisional` and can change or disappear.

**Calibration on real data:** the first thresholds gave 55 signals per 100 candles, i.e. noise. Requiring a new extreme for absorption and exhaustion, the 10% delta rule and the cooldown brought this to 24–33 per window (5m × 100, 1m × 200, 15m × 100).

**API and UI:**
- `GET /api/v1/signals` returns rules, evidence, book context, multi-timeframe context and parameters. It takes 0.5–1.6 s per 100 candles and 0.13 s for the live poll.
- Chart badges A/E/T/S/D (bullish below the level, bearish above; white ring = with the higher-timeframe flow; dashed = provisional), plus zone bands and an evidence tooltip.
- A Signals sidebar tab with type filters and click-to-centre. Settings are remembered.
- **Signal UX redesign** (the user found the first 16 px in-cell badges hard to see):
  - **Markers:** arrow pills sit outside the candle, bullish below the low and bearish above the high, so they never cover footprint numbers. They are solid green or red with a dark halo, show the full name when there is room, and stack when several share a candle.
  - **Location:** the exact row or zone is outlined inside the candle.
  - **Level lines:** dashed lines for absorption, sweep and trap levels (the newest 12) run right until price trades back through the level. Untested levels are tagged at the plot edge.
  - **Signals row:** a summary-table row of coloured letters per candle, visible whatever the price scroll, with a hover list.
  - **Off-screen chips:** "◀ n signals ▶" at the plot edges jump to the nearest hidden signal.
  - **Selection:** clicking a marker or a list row selects it, dims the others and scrolls the list.
  - **Legend:** shortened so it fits on one line; the full meanings are in tooltips.

**Tests:** 56 backend unit tests (14 for signals), 20 integration tests against real data, 23 frontend data tests. The TypeScript check and the production build in the Docker image pass.

**Limits:**
- Thresholds are fixed defaults and cannot be changed from the UI.
- Signals depend on the selected row size and interval.
- 1h has no higher timeframe.
- Book evidence only exists from 2026-11-05 18:29 UTC.

Phase 4 is committed as `a682c99`.

### 6.5 Phase 5 — Research & Alerts (branch `codex/phase-5-research`, 2026-11-06)

**Binance adapter** (`backend/app/providers/binance.py`, `app/markets.py`):
- **Market registry:** keyed by the stored `exchange` value; it now holds only `BINANCE_USDM`. Every endpoint takes `exchange=`; row sizes, depth and tick are per market. `GET /api/v1/markets` lists them.
- **Endpoints:** Binance moved its futures streams. `aggTrade` is now served only on `wss://fstream.binance.com/market/...`; the legacy `/ws` path connects but sends no trades. Books come from `/public/...` as `depth20@500ms` partial snapshots, and each replaces the last. Verified live 2026-11-06.
- **Trade IDs:** aggregate trade IDs are contiguous. A jump queues the missing ID range, which is re-fetched from `/fapi/v1/aggTrades?fromId=` at about 100 calls/min. IDs at or below the last stored one are dropped as duplicates.
- **Restarts:** on startup the feed resumes from the highest stored ID (within `BINANCE_BACKFILL_MAX_HOURS`). Re-fetched trades are stored with `live=False`, so they are not published live or given to alert listeners. The tick is checked against `exchangeInfo` (0.10, verified).
- **Verified:**
  - A simulated 334-ID gap was backfilled completely (589 unique, contiguous IDs).
  - A container restart backfilled 102 trades.
  - `GET /feed/gaps?exchange=BINANCE_USDM` reports exact `trade_gaps` (none so far) and `duplicate_trade_ids` (0).
- **Book-only outages:** an outage whose trades are complete is labelled "book not recorded (trades complete)" rather than shaded as offline.
- **Storage cost:** about 150 MB/day.

**Sub-second time parameters:** clickhouse-connect formats `datetime` query parameters to whole seconds, silently. `api.client()` now returns a `PreciseClient` that sends every datetime as a `DT64Param`. Earlier queries were unaffected (they only used bar boundaries), but exact-millisecond lookups in the backtest matched nothing until this was fixed.

**Historical replay:**
- **Backend:** ranges may end at any second. `/footprint` and `/signals` cut the forming bar at `end`, and a bar counts as closed only if it ends by `min(now, end)`. `/trades/recent?end=` and `/orderbook/latest?at=` (the snapshot in force, within 1 min) serve the tape and book.
- **Heatmap:** `/heatmap` reads whole 10 s rollup buckets and adds the raw-snapshot tail. An integration test shows this equals a full raw scan.
- **Frontend:** a replay clock (ref) advances by real elapsed time × speed (1–300×), never past now − 2 s. Each 500 ms frame re-reads exactly the bars touched since the last frame (`barsSince`), plus the tape and book at the clock. Jumping reloads everything. Live WS trades and books are ignored during a replay; alerts are not.
- **Verified in the browser:** playing at 60× advanced 6.5 min in 6.5 s; the tape and book stopped at the clock; signals appeared as bars closed.

**Research** (`backend/app/research.py`, `research_api.py`, page `/research`):
- **Signal statistics:**
  - **Measurement:** entry is the next bar's open, and the signed move is measured h bars later from bar closes. MFE/MAE come from highs and lows.
  - **Intervals:** hit rates carry a 95% Wilson interval, and the mean move a 95% normal-approximation interval.
  - **Baseline:** the same measurement from every bar.
  - **Exclusions:** windows that overlap data gaps or run past the data are excluded.
- **Backtest:**
  - **Positions and entry:** one position at a time. Entry is the first trade at or after the signal bar's close, at the worst price printed in that millisecond, plus slippage.
  - **Stop:** beyond the signal bar's extreme plus a buffer, or a fixed distance from entry.
  - **Target and time exit:** the target is an R multiple rounded away from entry onto the tick grid. It fills only on a trade-through (or on a touch, if selected). The time exit is at the first trade after N bars.
  - **Same-millisecond rule:** when the stop and the target fall in the same millisecond, the stop is taken.
  - **Costs:** fees in bps per side.
  - **Data gaps:** exact trade-ID gaps for Binance; book silences of 10 s or more for CoinSwitch. Holding windows that overlap a gap are skipped.
  - **Simulation:** `ClickHousePriceSource` answers each step with a few small queries. An integration test shows it produces exactly the same trades as the in-memory reference `ListPriceSource` on 12 h of real data.
  - **Statistics:** win rate (Wilson), expectancy in R (with interval), profit factor, drawdown in $ and R, streaks, exit reasons, and breakdowns by kind, side and higher-timeframe agreement. Samples under 30 trades are flagged.
- **First real result (CoinSwitch, 5m, 3 days, defaults):** 67 trades, 22% win rate, expectancy −2.0R (95% interval −2.55R to −1.47R).
  - **Fees:** at the assumed 5 bps per side, about $76 per round trip against an average risk of $86, fees are most of the loss. Gross P&L was −$1.4k and net −$6.6k per 1 BTC.
  - The fee default is an editable assumption, not CoinSwitch's published schedule.
  - These are past results on 2–3 days of data with 8.6 h of gaps, not evidence of an edge either way.

**Alerts** (`backend/app/alerts.py`, `sql/004_alerts.sql`):
- **Rule types:** price cross (above, below or either), large aggressive order (fills in one millisecond and side summed; side filter), signal on bar close (kinds, directions, higher-timeframe filter, interval, row size), bar delta, and feed silent.
- **Firing:** "once" (the rule disables itself) or "every" with a cooldown.
- **Storage:** rules are stored in a ReplacingMergeTree, and events in `alert_events`.
- **Evaluation:**
  - Only the ingesting backend evaluates rules, on live trades only (trades older than 30 s are skipped).
  - Bars are checked 3 s after they close. Nothing is fired for the past after a restart.
  - Rules are re-read every 10 s.
- **Delivery:** Redis `alerts` → `/ws/market` → pop-up, beep and optional desktop notification.
- **Chart:** right-click the chart for an "alert at this price"; armed levels show as amber lines with an axis tag.
- **Verified live on Binance:**
  - Price, large-order and bar-delta alerts fired.
  - Signal alerts fired 3 s after the bar closed and matched `/signals` for those bars exactly.
  - Test rules and their events were removed afterwards.

**Tests:**
- **Backend:** 72 unit tests after the CoinSwitch removal (Binance 5, book validation 2, research 8, alerts 7, storage 8) and 25 ClickHouse integration tests. The integration tests include the mid-bucket heatmap equals the raw scan, and the SQL backtest equals the reference.
- **Frontend:** 26 data tests (replay range and clock helpers). The TypeScript check and the production build pass.

**Limits and open items:**
- **Binance order books:** cannot be backfilled.
- **Signal thresholds:** are not tunable from the UI.
- **Backtests:** cover one symbol, one position at a time, per 1 BTC, with no funding.
- **Alerts:** in-app only (no email, Telegram or webhook delivery). Desktop notifications need the browser permission.
- **Host sleep:** the stack runs on the user's Mac. Overnight 2026-11-06→07 the Mac slept from 23:22 IST with ~15-minute dark wakes (pmset log); the feed reconnected on each wake and backfilled every missed trade (0 trade-ID gaps, 0 duplicates), but order books for those ~13 hours are missing (25 silences of 4–58 min). Continuous book recording needs a host that does not sleep.
- **ClickHouse client pool:** urllib3 logs "Connection pool is full" under concurrent UI queries; connections are discarded rather than reused. No query or insert failed.

### 6.6 Historical trades import (branch `codex/archive-import`, 2026-11-07)

Phase 5 (with the CoinSwitch removal) was fast-forwarded onto local `main` (`c093262`); nothing is pushed.

- **Importer** (`backend/app/archive_import.py`, `python -m app.archive_import --days N [--end DAY]`): downloads data.binance.vision daily aggTrades zips (streamed, SHA-256 verified), parses every row with `parse_agg_trade`, and inserts straight into ClickHouse (no Redis, no alerts). Per 100k-row batch, IDs already stored are skipped and compared field by field (price, quantity, time, maker flag); mismatches are reported and stored rows are never changed. Days without a daily file fall back to the monthly zip, filtered to that UTC day. Raw payload: REST shape plus `"src": "archive"`.
- **Verified on real data:** 2026-11-06 overlapped the live recording: all 773,073 live-stored trades equal the archive (0 mismatches), and the 691,847 earlier trades were filled in exactly. A re-run inserts 0. Then 2026-10-07..11-05 were imported: 32,198,612 trades, 0 mismatches, 0 IDs missing inside any file.
- **2026-10-28 is missing upstream:** no daily file, and the October monthly file jumps from ID 3498290466 (10-27 23:59:59.473) to 3499251587 (10-29 00:00:00.006), 961,120 IDs. REST `aggTrades` only serves the last 2 days. It stays an exact, reported gap; research excludes it.
- **`agg_trade_id` column** (`sql/005_trade_ids.sql`, `UInt64 DEFAULT JSONExtractUInt(raw_payload, 'a') CODEC(Delta, ZSTD)`): gap, duplicate, resume and import lookups no longer parse JSON. Materialized once on the existing parts; a cityHash64 fingerprint of all 33,786,020 pre-existing rows over every original column was identical before and after, and the column equals the payload ID on every row. 14 MB on disk.
- **Gap check rewritten:** IDs are summarised per 100k block (min, max, count, distinct); only blocks with holes are read row by row. A month (33.8M trades) takes ~6.6 s through `/feed/gaps` (the old window-function query ran for over 5 minutes, and the terminal re-requested it while it ran). An integration test checks it against the row-by-row scan of the payload IDs.
- **Store after import:** 33.8M trades, 1.24 GiB on disk (~46 B/trade, ~67 MB/day).
- **First month-long research run (5m, 2026-10-07..11-07, defaults):** 8,928 bars, one data gap (10-28) excluded. Signal hit rates 3 bars ahead sit near 50%; the baseline itself was 52.9% bearish / 49.2% bullish. Backtest: 1,481 trades, win rate 26.3% (24.1–28.6%), expectancy −1.45R, gross −$7,115 before $119,706 of fees at the assumed 5 bps per side. These describe the past month only.
- **Open:** each month-long research request takes ~3 minutes (bars are rebuilt from raw trades per request); 72-hour defaults remain fast. Optimising this (pre-aggregated bars) is the next performance step.
- **Tests:** 82 backend unit (archive import 9), 26 ClickHouse integration, 26 frontend.

### 6.7 Production platform (branch `codex/platform-v1`, 2026-11-07)

Branches up to the archive import were merged into `main` and pushed (`efc41d4`).

- **Accounts (`app/auth.py`, `app/db.py`, `backend/pg`):** Google OAuth code flow with PKCE, state and nonce in Redis (10 min); the ID token is verified against Google's JWKS (issuer, audience, expiry, nonce, verified email). Sessions: 256-bit tokens in HttpOnly SameSite=Lax cookies (Secure on https), SHA-256 stored in Postgres, 30 days, hourly expiry cleanup. Optional allowlist. Dev sign-in link (`python -m app.devtools login-link`) only outside production. 19 auth tests (forged/expired/replayed tokens, open redirects, PKCE vector).
- **Per-user data (Postgres):** settings (synced from the terminal), alert rules/events (moved from ClickHouse; delivered on `alerts:<user id>`), saved backtests. Checksummed migrations under an advisory lock.
- **Gateway (`deploy/Caddyfile`):** one origin for app and API on :3000 locally, automatic HTTPS in production, CSP and security headers. Every data route and the WebSocket require a session; writes require our Origin; per-user research rate limit; non-root containers; `/healthz`, `/readyz`; production refuses unsafe settings; API docs off in production.
- **Pre-built bars (`sql/007`):** `footprint_1m` and `bars_1m` fed by materialized views, backfilled once and verified against raw totals (33.8M trades, ~10 min, one-off). Queries read whole minutes from rollups and edge minutes from raw trades (exactly equal; integration tests). Closed days of built bars cached in Redis as exact integer arrays, HMAC-signed, invalidated by each day's trade count and volume, warmed hourly. Backtest prices stream in 6 h RowBinary chunks into numpy. Linear higher-timeframe context, groupBitmap gap check. Month 5m backtest: 175 s → ~21–27 s warm. Research runs in worker threads, 2 per process.
- **Full-depth order book (`providers/orderbook.py`, `sql/008`):** local book from a 1000-level REST snapshot plus `depth@100ms` diffs with Binance's sequence rules; reads limited to the 1000 maintained levels; rebuilt on any gap. Emits the exact top 20 (stored, 500 ms), grouped rows for every row size (live `book:<ex>:<sym>:<row>`), and the whole book in $1 rows every 2 s (stored, ~2 KB/snapshot, 10 s rollups). The ladder at $10 rows now has 15–20 rows per side instead of 2–3 (Binance's depth20 stream only reached about ±$2). The heatmap uses full depth per slice where recorded.
- **Terminal redesign:** one-screen layout; time axis under the plot; panes (bar delta with % of volume, volume, CVD) and an optional stats table; OHLC legend with change and volume; standard controls (wheel = time zoom at cursor, Ctrl/pinch = price zoom, axis drag scaling, double-click reset, keys); Layers and Panes menus; $10 default rows; heatmap off by default; continuous ladder centred on the touch; replay presets and a floating replay bar; session VWAP ±1σ/±2σ (exact tick prices) and naked POCs; saved research runs.
- **Production (`docker-compose.prod.yml`, `deploy/README.md`, `deploy/backup.sh`):** only 80/443 published, required secrets, log rotation, Redis memory policy, Postgres daily backup, optional order book retention (`ORDERBOOK_RETENTION_DAYS`, default keep).
- **Not done yet:** payments/subscriptions and the marketing site (deferred by the user); email/Telegram alerts (declined); liquidations/funding/open-interest data; component tests for React; a separate research worker service if research load grows.

### 6.8 Speed and data (branch `perf/speed-and-data`, 2026-11-08)

The marketing site, the Undercandle brand and the PWA landed on `main` first (`1faedd5`). This branch is the first of the terminal work (speed and data; then scalability, UI/UX, reliability; new order-flow features last).

- **Baseline (measured in Chrome on the terminal, 1h bars, $10 rows, 2.3 trades/s):** 102 frames over 50 ms in 69 s (2.9 s of blocked main thread), p95/p99 frame 32.8/83 ms, 53 fps; 89 API requests and ~800 KB per minute per open terminal (the heatmap alone ~740 KB/min although the footprint view does not draw it); the 2-bar live footprint took ~630 ms, mostly six new ClickHouse clients at ~20 ms each.
- **Frontend:**
  - Stream messages are applied together: one render per server batch (or per 100 ms for single messages), not per trade.
  - The heatmap is fetched only while drawn (liquidity view or depth pane).
  - Hidden tabs stop polling and reload when shown.
  - The chart reads its size from its ResizeObserver instead of `getBoundingClientRect` in every frame (forced layout).
  - `indexBars` caches parsed rows per bar object.
- **Live forming candle (`components/live-bar.ts`, `GET /api/v1/footprint/live`):**
  - The server returns the forming bar from raw trades in one SELECT, so `last_trade_id` is exactly the highest trade it counts.
  - The client adds streamed trades with a higher ID in exact 1e-8 integer units; imbalances, stacks, POC and value area are ported from `footprint.py`; session CVD and VWAP continue from `session.delta_before` and `session.moments`.
  - The snapshot is re-read every 30 s and after a reconnect; each candle is read back 1.5 s after it closes (with signals and big trades); full reload every 60 s.
  - Self-check: whenever a new snapshot covers exactly the trades of the streamed candle, the two must be identical; a difference is logged as `[live] streamed candle differed from storage` (a `performance.mark("undercandle:live-check")` counts the checks).
  - A backend without the endpoint (404) falls back to the old 2 s polling.
- **Backend:**
  - Trades carry their Binance aggregate ID on the wire (`Trade.trade_id`, wire `id`).
  - `app/live.py` `LiveHub`: one Redis pattern subscription per process; each socket gets one frame per 100 ms (`{"type":"batch","items":[...]}`); trades are compacted once per process to the fields the terminal uses; book channels are conflated; a socket more than 20k messages behind is closed (1013) and reconnects. Before: one Redis connection per socket, polled every 20 ms.
  - `shared_when_live`: identical live requests (no start/end) to footprint, footprint/live, signals, heatmap, trades/large, trades/recent and feed/gaps share one computation and its result for 1 s.
  - `api.client()` is one process-wide client: no session id (safe for concurrent queries), pooled HTTP connections (32); `close()` on it is a no-op, closed at shutdown.
- **No Web Worker:** JSON.parse of the largest response (100 bars at $0.10, 5.5 MB) takes 12 ms on the main thread, but structured-cloning it back from a worker takes 10–52 ms; a worker would be slower.
- **Measured after (same view, 2.8 trades/s, live mode):** p95/p99 frame 17.6/17.7 ms, 59 fps, 74 ms blocked in 95 s; 10.7 API requests and ~83 KB per minute per terminal (most of it the 60 s full reload). 50 identical concurrent `/footprint/live` requests ran 1 ClickHouse query. 50 extra sockets: every socket received every trade, no duplicates; backend 5.7% CPU.
- **Tests:** backend 134 unit (live hub, request sharing, forming bar) + 35 ClickHouse integration (`query_forming_bar` equals the rollup path: rows, OHLC, count, moments; exact watermark); frontend 58 (live-bar parity with Python on 1,261 trades from `tests/fixtures/live_bar_fixture.py`).

### 6.9 Scalability and infrastructure (same branch, 2026-11-08)

- **Three backend roles from one image** (`docker-compose.yml`): `ingester` records every market and evaluates alerts (exactly one may run, or every trade is stored twice); `api` serves the terminal and the live WebSocket and is stateless (`--scale api=N`); `research` serves `/api/v1/research/*` and keeps research bars warm (`RESEARCH_PREWARM_ENABLED`), so long backtests never slow the terminal.
- **Gateway (`deploy/Caddyfile`):** research requests go to `research`; everything else under `/api` and `/ws` is balanced over the `api` copies found by DNS (`dynamic a api 8000`, `least_conn` because live sockets are long-lived, health checks on `/healthz`).
- **Several markets (`app/markets.py`):** `BINANCE_SYMBOLS=BTCUSDT:0.1,ETHUSDT:0.01` (symbol:price tick, first is the default). Markets are keyed by (exchange, symbol) everywhere: feeds, storage, live channels, alerts (an ETH trade cannot fire a BTC rule), research. Row sizes are whole multiples of each market's tick. ETH has been recorded since 2026-11-08 19:36 UTC.
- **Order book retention in two tiers:** `ORDERBOOK_RETENTION_DAYS` (raw snapshots, ~150 MB/day) and `ORDERBOOK_ROLLUP_RETENTION_DAYS` (10 s rollups the heatmap reads, ~25 MB/day), both default 0 = keep everything (the user chose to keep everything). Trades never expire.
- **ClickHouse clients:** `new_clickhouse_client()` sets `autogenerate_session_id=False`; with a session id, concurrent queries through one client failed ("concurrent session"). Regression test: six feeds resume at once through one client.

### 6.10 UI and UX (same branch, 2026-11-09, in progress)

- **Header layout:** the end toolbar no longer shrinks (it pushed the account picture off screen at 100% zoom on 1366–1512 px screens); up to 1360 px the header wraps to two rows. Checked for overflow at 1190, 1280, 1366, 1512 and 1920 px.
- **Feed health (`components/feed-health.ts`, `live-health.tsx`, `GET /api/v1/time`):** the header's Live indicator shows the median exchange → screen latency over 10 s, timed on the server's clock (NTP-style offset from the lowest-RTT of 5 samples, re-measured every 5 min), and opens a panel with last trade age, trades/s, buy share, uptime, reconnects and gaps in view. Amber over 1.5 s latency or 15 s without a trade.
- **Time & sales:** trades/s and a 10 s buy/sell flow bar; a "Hide <" size filter that fills the list with stored orders from the last 6 h (`/api/v1/trades/large`) and keeps streamed ones that pass; two highlight levels (large, and 5× large). Sizes are in the market's own coin.
- **Command palette and shortcuts (`command-palette.tsx`, `command-search.ts`):** ⌘/Ctrl+K searches every setting (markets, intervals, views, rows, panes, layers, replay, research, tour); single keys outside fields: 1–6 interval, F/L view, ? shortcut list with the chart's real colour key.
- **Drawing tools (`components/drawings.ts`, `GET/PUT /api/v1/me/drawings/{exchange}/{symbol}`, table `user_drawings`, migration `003_drawings.sql`):** horizontal line, trend line, box; points are (epoch ms, raw price), so drawings keep their place across intervals, row sizes and zoom. Select by clicking a line or box edge (the inside of a box still pans), drag the body or handles, Delete removes, Esc cancels; ⌥/Alt+H, T, B pick tools. A selected trend line or box shows price change, %, bars and time. One list per user and market, at most 200, validated by the server (ids, kinds, point counts, finite positive prices, times before 2100). Drawing stays off until the list has loaded, so a failed load can never be followed by a save that wipes the stored list; saves are debounced 600 ms, sent with keepalive on page close, retried on network or 5xx errors. Two tabs editing the same market: last save wins.
- **First-run tour (`components/tour.tsx`):** six spotlight steps (market, view, chart, drawing tools, side panel, live feed and ⌘K), shown once per browser after the chart loads (`localStorage` key `orderflow.terminal.tour.v1`), again from the status bar or ⌘K.
- **Layouts (`components/workspaces.ts`, `workspace-menu.tsx`):** named snapshots of the layout settings (market, interval, rows, bars, view, liquidity style, panes, layers; not alert sounds or big-trade sizes), at most 20, stored in the account settings document (`workspaces`, `workspace` = last applied). The toolbar button shows the active layout and a dot once it changed; Update, replace by name, two-click delete; also in ⌘K. A research link keeps its own view but takes the account's layouts, so its save cannot drop layouts made elsewhere. A layout for a market no longer recorded keeps the current market and row size.
- **Second chart (`components/second-chart.tsx`, `use-live-footprint.ts`, `chart-link.ts`):** "+ Chart" (or ⌘K "Second chart") puts a live footprint beside the main one with its own market, interval and row size (saved in the settings and in layouts as `split`). It starts on the same market at a contrasting interval (15m beside 1m–5m, 5m beside 15m–1h). Its forming candle is built from streamed trades on a stored snapshot, like the main chart; for the main chart's market it takes the main socket's trades (`Channel<TradeBatch>`, no second socket), for another market it opens `/ws/market?trades_only=true` (trades only: no book stream, no second copy of alerts; `api.market_channels`). The crosshair is linked both ways through `Channel<CrosshairEvent>` without re-rendering the page: time always, price only on the same market. Drawings show read-only on a same-market second chart. Live only: hidden during a replay. A market change starts at that market's default row size. The main chart's data effect was left as it was; it and `useLiveFootprint` share `live-bar.ts`, and the main chart could move onto the hook later.
- **Load note:** a cold `/api/v1/footprint` for BTC 5m × 100 bars at $1 rows took 10–20 s (under 4 s once cached); worth looking at in the server-load review.
- **Tests:** backend 178 (with ClickHouse integration), frontend 78.

### 6.11 Reliability and quality (same branch, 2026-11-09)

- **Load test (`backend/scripts/loadtest.sh`, `loadtest.py`, `loadtest_report.py`):** starts a read-only API container (`INGEST_ENABLED=false`) from any image on the compose network, warms it up, drives it with simulated terminals (old or new polling schedule, or sockets only) from a generator container (20 users per worker process; it creates a throwaway load-test user and session and deletes both), samples the target's CPU and memory with `docker stats`, and attributes ClickHouse work by the target's IP in `system.query_log`. Live delay is timed from Redis (a reference subscriber in each generator process) to socket delivery; the generator reports its own loop lag as a validity check. Results and the old-vs-new comparison: `docs/server-load-report.md`, raw `docs/loadtest/2026-11-09.jsonl`. To compare with an older commit: `git worktree add /tmp/old <commit> && docker build -t ofi-loadtest-old /tmp/old/backend`.
- **Metrics (`backend/app/metrics.py`, `GET /api/v1/admin/metrics`, `/status` page):** every process counts HTTP requests by route template (pure ASGI middleware), ClickHouse queries and their time (in `PreciseClient`), live sockets, shared-result hits and event-loop lag (0.5 s probe), and publishes a snapshot with per-second rates to Redis every 5 s (`metrics:process:<role>:<host>:<pid>`, 20 s expiry); the ingester adds writer queues and feed state. The endpoint and page are for admins: role `admin` or an email in `ADMIN_EMAILS`.
- **Screenshot tests (`frontend/e2e`, `npm run e2e`, Playwright 1.63 = the cached Chromium 1243):** recorded responses of one fixed window (BTCUSDT, 40 bars to 2026-11-09 06:00 UTC, `backend/scripts/capture_fixtures.py`), a frozen clock and a mocked WebSocket; no backend or sign-in. Covers the terminal at 1366/1512/1920 px (plus a no-horizontal-overflow and account-visible check), liquidity map, second chart, ⌘K, shortcuts, the tour, drawing a line (asserts the PUT), and the status page (admin and non-admin). Tolerance 0.2% of pixels (1% let a real layout change through). Refresh baselines with `npm run e2e -- --update-snapshots=all`.

### 6.12 Server-load fixes (same branch, 2026-11-09)

Measured and explained in `docs/server-load-report.md` parts 2 and 3.
- **ClickHouse config (`deploy/clickhouse/`, mounted by compose):** logging at warnings (the image defaults to trace), `log_processors_profiles`/`log_query_views` off, system logs expire after 7–14 days, and the `api_reader` user (read-only `readonly=2`; 4 threads, 60 s, 2 GB per query; 32 concurrent). Its password is `CLICKHOUSE_READ_PASSWORD` (empty in development, required in production).
- **Reads:** `api.client()` connects as `CLICKHOUSE_READ_USER` when set (compose sets `api_reader` for every backend role); `_timed` holds one of `CLICKHOUSE_READ_CONCURRENCY` (8) slots per process, so bursts queue instead of piling onto ClickHouse; the wait is in `/status`. The recorder's writers keep the default user.
- **Encoding:** `backend/app/encoding.py` `EncodedJSONRoute` (the market-data router): dict and list results are encoded with orjson, skipping FastAPI's `jsonable_encoder` and response validation; output is identical (tested); endpoint functions still return dicts. Gzip level 5.
- **Recorder writes:** `TableWriter` waits `FLUSH_SECONDS` (1 s) after a batch's first row, then inserts up to 5,000 rows through a reusable insert context (no DESCRIBE per insert). Closed candles are read back 2.5 s after they close.
- **Workers:** `API_WORKERS` (uvicorn `--workers`) for the `api` service, default 1: sharing is per process, so more workers multiply ClickHouse load (measured).
- **Load tests:** run against `backend/scripts/test_clickhouse.sh up` (a CPU-capped copy with the last N hours), `TARGET_CLICKHOUSE=ofi-ch-test`, with `TARGET_CPUS`/`GENERATOR_CPUS`. Never above ~50 users against the live ClickHouse: on 2026-11-09 that starved the recorder three times and lost about two minutes of order-book snapshots (trades complete).

### 6.13 Shared live results, stream role, event-driven reloads (same branch, 2026-11-09)

- **`backend/app/sharing.py`:** `@live_shared` marks endpoints (footprint, footprint/live, signals, heatmap, trades/large, trades/recent, feed/gaps); `EncodedJSONRoute` answers their live calls (no start/end) from `RESULTS`: per-process single-flight plus a Redis lock/value (`live:l:`/`live:v:` + key, 1 s TTL, 20 s lock) holding the encoded JSON. Direct function calls always compute. Redis down → per-process only.
- **`stream` service:** `/ws/*` in the Caddyfile; `ROLE=stream`; `LiveHub` subscribes on the first socket. `api` serves HTTP only.
- **Reloads:** `Storage.trades_mark()`/`wait_trades_stored()` (FIFO barrier) and `publish_data_changed()`; `BinanceFeed.backfill` announces the stored span on `data:<exchange>:<symbol>`; `market_channels` includes it. Terminal and second chart: full window on open/visibility/reconnect/`data_changed` in the window/15 min; newest 3 bars + session profile every minute.
- **Load-test tooling:** `loadtest.sh` `STREAM_COPIES`/`STREAM_CPUS`, `TARGET_ENV`, `TARGET_WORKERS`; `test_clickhouse.sh` applies the schema itself after the image's init server has handed over.

### 6.14 Category 4: liquidations, open interest, funding (same branch, 2026-11-09)

- **Recording (`providers/binance_derivatives.py`, schema `backend/sql/009_derivatives.sql`):** a third Binance connection per market on the market endpoint, `<symbol>@forceOrder` + `<symbol>@markPrice@1s`; tables `liquidations` (side = the forced order's side: SELL = long liquidated), `mark_prices` (1/s), `open_interest` (ReplacingMergeTree; `live` every 10 s from `/fapi/v1/openInterest`, `history` 5-minute points from `/futures/data/openInterestHist`, 30 days, resumed from the stored end) and `funding_settlements` (`/fapi/v1/fundingRate`, 90 days, every 10 min). Writers are lazy (no client in non-recording processes) and batch 2–10 s. Live: `liq:` (every liquidation) and `deriv:` (conflated newest mark/funding/OI) channels, forwarded by `/ws/market` (`liq:` also on trades-only sockets). Limitation shown to users: Binance pushes at most one liquidation per symbol per second and has no liquidation history.
- **API (`derivatives_api.py`):** `/api/v1/liquidations` (orders newest first with `min_usd`, per-candle long/short quantity, USD and count, a `coverage` note) and `/api/v1/derivatives` (per candle: last open interest, mark, index, funding, next funding; `open_interest_before`; settlements). Both `@live_shared`; all times UTC (ClickHouse returns buckets without a zone: `_utc`).
- **Terminal:** liquidation diamonds on the chart (red = long liquidated, green = short; size by value; tooltip), the Liquidations layer chip (saved, in layouts), panes `liq` (USD per candle, longs down) and `oi` (change per candle, level as text), the header's Funding · OI cell (`funding-stat.tsx`: live from `deriv:`, countdown, basis and OI in its tooltip; replay values from the bars), colour key entries. Data logic in `components/derivatives-data.ts` (zone-less times read as UTC).

### 6.15 Category 4: spot vs perpetual CVD (same branch, 2026-11-09)

- **Recording (`providers/binance_spot.py`):** `BinanceSpotTrades(BinanceFeed)` per perpetual: the spot aggTrade stream and `/api/v3/aggTrades` backfill, trades in `trades` with exchange `BINANCE_SPOT` (`markets.SPOT_EXCHANGE`, `spot_market_for`), `publish_live = False` (no Redis fan-out, no alert listeners), backfills announced on the perpetual's `data:` channel (`announce_as`). Started in `app.state.spot_feeds`, apart from `feeds`. Recording began 2026-11-09 16:38:56 UTC.
- **API:** `/api/v1/cvd/spot-perp` (`derivatives_api.py`): per candle perp and spot delta, volume and CVD since 00:00 UTC (`query_flow`: footprint_1m minutes plus raw edges, tested equal to raw trades); spot is null for candles starting before the first spot trade.
- **Terminal:** pane `spot` ("Spot CVD" chip): blue perp and pink spot CVD on one scale, broken at sessions, values and gap on the right; read only while the pane is shown.

### 6.16 Category 4: pulled walls (same branch, 2026-11-09)

The "spoof detection" item, named for what the data can show: intent cannot be seen, so nothing is called spoofing.
- **Detection (`providers/pulled_walls.py`, in the recorder):** `PulledWallDetector` per perpetual, fed every trade (`handle_trade`) and the full local book grouped in rows of 10 ticks at every book emit (`emit_book` -> `_detect_walls`). A wall = a row >= `wall_multiple` x the median row within `track_bps`, and >= `min_wall_usd`; pulled = after resting >= 10 s it loses >= 70% within 3 s while still a wall, price within 20 bps and no farther than when it formed; confirmed 2 s later (book time) only if trades at that row stayed < 25% of what left and it has not refilled; 30 s cooldown per row. Only rows the kept book (best 1000 levels; ~18 bps on BTCUSDT) fully covers are watched. Resets (no events) on a book resync, a trade-ID gap, a closed trade socket or 3 s without a trade message. Thresholds are the versioned `Rules` (stored per event as `rules`).
- **Calibration:** `backend/scripts/pulled_walls_replay.py` replays the detector over stored `orderbook_depth` ($1 rows, 2 s) and trades (BTCUSDT only: its detection row is $1); it reproduced the live events of the same minutes. Rules v1 (5x, $100k) fired ~1000/h on BTC, mostly market makers re-quoting ladders (67% confirmed at the same instant); v2 (15x, $1M) ~9/h, median wall ~35 BTC, none simultaneous. ETH ($0.1 rows) cannot be replayed from the stored depth; its live rate is watched instead.
- **Storage/live:** table `pulled_walls` (`backend/sql/010_pulled_walls.sql`, writer batched 5 s), channel `pull:<exchange>:<symbol>` (in the hub's patterns and full `/ws/market` sockets).
- **API:** `/api/v1/pulled-walls` (`derivatives_api.py`, `@live_shared`): the window's events under the current rule version only (older versions stay stored), each with its evidence and a coverage note.
- **Terminal:** "Pulled walls" layer chip (setting `showPulledWalls`, in layouts), crossed hollow squares at the row (blue bid, amber ask, sized by value), evidence tooltip, legend count. Below 1500 px wide four layer chips use short labels (aria-label keeps the full name) so the layers row stays one line at 1366 px.

### 6.17 Category 4: iceberg candidates (same branch, 2026-11-10, recording only)

- **Why not shown yet:** the first design (episodes over the stored 500 ms top-20 snapshots, replayable with a replay script) was calibrated and rejected: most "traded far more than shown" events were single taker orders sweeping a level that filled up between two snapshots (e.g. 1.4 BTC taken where 0.004 showed), then broken within ~2 s; Binance RPI fills were ruled out (`nq` equals `q` on every trade). Snapshots are too coarse to tell hidden size from orders posted between them, and no finer book history is stored.
- **Detection (`providers/icebergs.py`, in the recorder):** `IcebergDetector` per perpetual compares each aggregate trade (one taker order at one price, one instant) with the size shown at that exact price in the last 100 ms depth diff before it, using the diffs' matching-engine time T. `LocalOrderBook.apply(event, changes)` reports (side, price, before, after) per level; every change of the last 5 s is kept. Trades are held until the book has passed their time (a late depth update cannot fake hidden size); fills drawn from one book state by several trades count once; trades before the first diff after a start or resync are dropped; resets like the pulled-wall detector. Episodes per (side, exact price) end after 5 s without a trade, when price trades through ("broken"), or after 10 min.
- **Storage:** `iceberg_candidates` (`backend/sql/011_iceberg_candidates.sql`): every episode with at least $25k filled beyond what was shown, with traded, hidden, shown_max, hidden_trades, trades, outcome and the detector version (`c1`). Not published live and no API or chart yet: thresholds (hidden x shown, value, repeated hidden fills, held) are to be chosen on these rows, applied when reading, after about a day of recording (started 2026-11-10 00:54 UTC).

## 7. Phase 2 implementation requirements

Complete the calculations in the original Phase 2 roadmap, in addition to the initial visualization already in the repository:

1. **Exact tick aggregation:** retain raw trade precision and provide deterministic aggregation into instrument ticks and user-selected display buckets. Validate bucket edges and decimal behavior; display aggregation must never rewrite raw history.
2. **Historical footprint reconstruction:** calculate footprint bars and price rows for a caller-selected historical time range, using stored raw trades. Define and test time boundary semantics, timezone/session boundaries, empty periods, and current candle behavior.
3. **Diagonal imbalance:** compare ask volume at a price with bid volume one price level below (and the reciprocal sell comparison according to the agreed ratio/threshold). Keep this distinct from same-price comparisons.
4. **Stacked imbalance:** detect configured runs of consecutive diagonal imbalances; define minimum levels and ratio/threshold explicitly and test edge cases.
5. **POC:** define the point-of-control volume basis and tie behavior, calculate it per footprint bar, and verify against known fixtures.
6. **VAH / VAL:** calculate value area high and low from the bar/session volume distribution using a documented value-area percentage and deterministic expansion/tie rules. Verify with known fixtures.
7. **Session volume profile:** aggregate volume by price over explicitly defined market sessions, with configurable/validated session timezone and boundaries; expose session POC and value area where appropriate.

Keep calculation logic in a testable footprint/analytics module rather than burying it in API controllers or Canvas code. The API should validate requests, call the calculation/query layer, and return a stable typed response. The UI should render those results without re-deriving business logic.

The two existing tabs remain separate:

- **Hybrid:** bid-side and ask-side volume, proportional bid/ask visualization, candle delta, POC, and the Phase 2 imbalance indicators.
- **Cluster:** bid quantity on the left, ask quantity on the right, aligned to clear price levels with readable values.

Both must show correct time and price axes, support runtime aggregation changes, handle empty candles and sparse rows, and update from live data without freezing. Phase 2 UI work is limited to presenting Phase 2 calculations and making this initial footprint visualization usable; the Phase 3 professional UI feature list remains future work.

## 8. Phase 2 completion gate

Phase 2 is complete only when all of the following are true:

1. Both Hybrid and Cluster views work independently.
2. All published aggregation options work in the UI and API, and the consistent default is `$1.00`.
3. Raw prices and quantities remain unchanged; bucket grouping is mathematically correct and deterministic.
4. Historical footprints can be reconstructed over a selected range from stored raw trades.
5. Diagonal imbalance and stacked imbalance are calculated and covered by tests.
6. POC, VAH/VAL, and session volume profile calculations are implemented, documented, and covered by known-answer tests.
7. Candle counts, boundaries, empty bars, and current bar behavior are correct.
8. Chart backing-store and viewport dimensions are bounded; only visible candles/price levels are rendered as appropriate; tested workloads do not freeze the browser.
9. Live market updates work with actual CoinSwitch data, and the limits of completeness/reconnect recovery are documented.
10. Backend automated tests pass; frontend type checks and production build pass; local integration tests pass where dependencies are available.
11. Known limitations and actual verification results are documented.
12. The completed changes are committed to a separate development branch.

Do not start Phase 3 until this gate is satisfied. Do not expand this gate with Phase 3/4/5 product features.

## 9. Phase 3, 4, and 5 boundaries

These phases are future work. Preserve the sequence and do not implement them as part of Phase 2 completion.

- **Phase 3** begins after Phase 2 is complete: bid/ask footprint ladder, zoomable chart, heatmap, CVD, time and sales tape, and market depth visualization.
- **Phase 4** follows Phase 3: absorption, exhaustion, trapped traders, liquidity sweeps, delta divergence, and multi-timeframe confirmation.
- **Phase 5** follows Phase 4: historical replay, strategy backtesting, alerts, performance statistics, and Binance provider adapter.

## 10. Existing API and data considerations

Current endpoints include:

- `GET /health`
- `GET /api/v1/market/status`
- `GET /api/v1/footprint` (`symbol`, `interval`, `candles`, `aggregation`)
- `WS /ws/market?symbol=BTCUSDT`

Current intervals include `1m`, `3m`, `5m`, `15m`, `30m`, and `1h`. Review endpoint contracts, validation, response schemas, ClickHouse connection lifecycle, query performance, and the historical-range parameters required by Phase 2.

Investigate duplicate ingestion, reconnect gaps, queue backpressure, ClickHouse retry behavior, Redis publication failures, shutdown, and feed-health reporting. Never silently discard trades or claim exactly-once/gap-free ingestion without a reliable provider identifier or recovery mechanism.

## 11. Development, test, and verification workflow

Before implementation, inspect the repository and local environment. Run read-only checks such as:

```bash
pwd
git status --short
git branch --show-current
python3 --version
node --version
npm --version
redis-cli ping
```

Check whether ClickHouse is available. Use a Python virtual environment and `backend/requirements.txt`; use `frontend/package.json` for frontend dependencies. Prefer local services over Docker for development as available. Do not expose `.env` secrets in output or commits.

Required Phase 2 tests should cover:

- Trade parsing for direct and array payloads; buyer-maker side classification; decimal precision; invalid trades.
- Aggregation bucket edges and all supported steps; empty candles; historical ranges and boundaries.
- POC, VAH/VAL, diagonal imbalance, stacked imbalance, and session profiles using deterministic fixtures.
- API validation and response schema.
- Frontend Hybrid/Cluster tabs, aggregation parameters, empty states, sparse/dense rows, large ranges, responsive rendering, and Canvas lifecycle/resize cleanup.
- Performance cases at 24, 100, and 200 candles, including sparse and dense price distributions. Measure API latency, rendered rows, canvas dimensions, and browser behavior where tooling permits.
- Python tests and syntax, TypeScript checks, Next.js production build, API tests, and local integration tests.

Run tests and live verification when performing implementation work. Report only commands and outcomes actually observed. Do not report a live-feed test as successful without receiving actual exchange messages. Do not replace live data with mocks for live verification; mocks are appropriate for deterministic unit tests.

## 12. Work sequence for Phase 2 implementation

1. Inspect local tree, Git status, branch, services, and existing code.
2. Audit provider ingestion, storage, API, footprint calculations, and frontend rendering.
3. Reproduce relevant defects and document root causes.
4. Create/use a separate development branch without disturbing uncommitted work.
5. Implement the isolated deterministic Phase 2 calculation layer and API contracts.
6. Add historical reconstruction, diagonal/stacked imbalance, POC, VAH/VAL, and session profiles.
7. Align aggregation validation/defaults and fix price/candle boundary correctness.
8. Redesign the footprint renderer around bounded dimensions and visible data.
9. Add automated tests for calculation, API, frontend, and performance requirements.
10. Run services locally where possible; verify actual CoinSwitch messages, Redis fanout, ClickHouse persistence, API output, and the UI.
11. Run required checks, fix failures, and repeat the affected verification.
12. Commit only after the full Phase 2 gate passes; otherwise report concrete progress and remaining gaps without calling Phase 2 complete.

## 13. Delivery report

For implementation work, report what changed, why, files changed, tests and commands actually executed, actual results, performance observations, known limitations, and commit hash if a commit was made. Never fabricate test results, market-feed observations, or completion status.

### 6.18 Category 4: profile tools (same branch, 2026-11-10)

- **API:** `/api/v1/profile` (`profile_api.py`, `@live_shared`): bid/ask volume per display row over any [start, end) up to 31 days, with POC, value area (70% default, `value_area_percent`) and delta, from `query_price_profile` (rollup minutes plus raw edges; verified live: the 2026-11-09 profile's volume equals the raw trade sum exactly). A future end is read up to now (`complete: false`); more than 20,000 rows is refused (larger rows).
- **Range profile drawing** (kind `profile`, accepted by `/api/v1/me/drawings`; tool button and ⌥/Alt+P): two points, only their times count; dashed time edges, volume per row from the left edge (value area brighter), POC line, summary label. `use-range-profiles.ts` fetches at each chart's row size (the second chart its own), caches finished spans for the session, re-reads running ones every minute, retries failures after a minute. Grabbed by its edges (`ChartMap.height`).
- **Prior day** layer (`showPriorSession`, default on, in layouts): the previous UTC session's pPOC, pVAH and pVAL (`range-profiles.ts` `priorSessionLevels`), drawn from today's session start; in a replay, relative to the replay clock's day. A naked POC on the same row is drawn once ("pPOC · naked").
- **Layers row:** "Pulled walls" and "Absorption" also shorten below 1500 px ("Pulls", "Absorb."), measured to keep the row on one line at 1366 px (about 19 px spare); the next layer chip there needs a structural answer (an overflow menu), not more short labels.

### 6.19 Category 4: signal tuning (same branch, 2026-11-10)

- **Backend (`signal_tuning.py`):** nine tunable thresholds (minimum bar volume, extreme lookback, cooldown; absorption volume ratio, dominance, rejection; exhaustion thin extreme; trapped confirmation bars; divergence opposing delta), each with a range and step; the rest of `SignalParameters` stays fixed. A tuning is a canonical string of the non-default values (`absorption_volume_ratio=3,cooldown_bars=2`), validated (422 on unknown, repeated, out-of-range or off-step values). `/api/v1/signals/settings` describes them.
- **One source of truth:** `/api/v1/signals` (`tuning` query, echoed canonical), research signal stats (`tuning` query) and backtests (`tuning` in the body; saved runs keep it), and signal alert rules (`tuning` stored canonical at creation; the engine groups rules by tuning, so each fires on its own thresholds). Verified live: a stricter absorption tuning changed only the absorption count (3 -> 2 over 16 h of BTC 5m).
- **Terminal:** setting `signalTuning` (account-wide, not part of layouts; kept when a layout is applied). "Tune…" in the Signals panel (and the command palette) opens a dialog of sliders grouped by kind, each with its default and a reset; changes apply after 350 ms and reload only the signals (`signalsLoadRef`); a response under an older tuning is dropped. The second chart uses the same tuning. New signal alerts take the current tuning and say so; tuned rules are marked in the list. Research reads the account's tuning, shows it, and a restored run brings back its own.
