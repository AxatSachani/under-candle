# Order Flow Intelligence Platform — Master Project Handoff

## 1. Role and objective

Act as the senior backend, frontend, data-engineering, and performance engineer responsible for completing this project. Work in the existing local repository, inspect the actual tree and Git status before editing, and never overwrite uncommitted user changes. Be critical of existing implementations; distinguish source-inspected behavior from behavior verified with running services or live exchange data.

Build an independent platform for analyzing executed market trades. The initial market is CoinSwitch Futures BTCUSDT perpetual (`EXCHANGE_2`). The platform is for analytics and order-flow visualization; it must not place or automate trades.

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
Market data provider (CoinSwitch first; Binance adapter in Phase 5)
  → provider adapter and trade normalization
  → Redis Pub/Sub live fanout
  → append-only ClickHouse raw trade storage
  → footprint/research APIs and isolated analytics engines
  → Next.js visualization and alerts/research interfaces
```

Keep providers behind an adapter boundary so CoinSwitch is the initial provider and Binance can be added in Phase 5 without coupling provider-specific payload logic to the footprint engine or UI. Keep trading analytics separate from UI. There is no order execution engine in this project's scope.

Raw trade integrity is required throughout all phases. Preserve original event and receipt timestamps, provider/exchange, symbol, exact source price and quantity, quote quantity where available, aggressor side, buyer-is-maker flag where available, and original payload. Do not round or mutate raw trade values to suit display aggregation. Apply display grouping at calculation/query time. All trading calculations must be deterministic and typed; validate inputs and document data assumptions.

## 4. CoinSwitch feed details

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

## 6. Current implementation status (as of 2026-11-05)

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

- **Phase 3, 4, and 5:** not started. Do not represent any of their features as complete.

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
