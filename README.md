# Order Flow Intelligence — Phase 2 (Phase 1 + Footprint Engine V2)

CoinSwitch Futures BTCUSDT public trade ingestion, ClickHouse tick storage, Redis live fanout, FastAPI footprint API, and Next.js Canvas terminal with two footprint views: Hybrid and Cluster.

## Start
```bash
cp .env.example .env
docker compose up --build
```
Frontend: http://localhost:3000 · API docs: http://localhost:8000/docs

## Data semantics
CoinSwitch's documented futures trade payload contains `E` (Unix ms), `p` (price), `q` (base quantity), `s` (symbol), `e` (exchange), and `m` (true when buyer is maker).
- `m=true`: seller is taker => aggressive SELL / BID volume.
- `m=false`: buyer is taker => aggressive BUY / ASK volume.

This is actual executed-trade data, not candle-direction inference. It is still not the same as resting order-book liquidity.

The documented payload has no stable trade ID or sequence number. This starter therefore does not claim exactly-once deduplication or gap-free reconnect recovery. The REST recent-trades endpoint is documented as signed/authenticated and rate-limited; automated backfill is not wired in yet.

`PRICE_TICK=0.1` is only a development default. Verify the instrument's actual tick size from CoinSwitch instrument metadata before trusting price aggregation.

## Footprint Engine V2
- Two selectable views: **Hybrid** (proportional bid/ask volume, candle delta, POC, and same-price 3:1 imbalance markers) and **Cluster** (bid/ask quantities side-by-side per price level).
- Default display aggregation: **$0.50**; selectable $1, $2, and $5 increments.
- Display aggregation is applied in the footprint query only. Raw event prices and quantities remain unchanged in ClickHouse.
- The price ladder is vertically scrollable when many aggregated price levels are present.
- The API returns a continuous candle time axis, including empty candles.

## Services
- FastAPI + Python Socket.IO async client
- ClickHouse append-only raw trade store
- Redis Pub/Sub live fanout
- Next.js + Canvas footprint view

PostgreSQL and order execution are deliberately excluded from Phase 1.

## Validation before trading
1. Verify `m=true => SELL`, `m=false => BUY`.
2. Reconcile stored quantity against received trade quantity.
3. Verify the BTCUSDT instrument tick size.
4. Compare feed totals against CoinSwitch.
5. Test reconnect behavior and record data gaps.
6. Do not use analytics as execution signals until data completeness is measured.

## Official docs
- https://api-trading.coinswitch.co/futures/websockets/connection
- https://api-trading.coinswitch.co/futures/websockets/trades
- https://api-trading.coinswitch.co/futures/websockets/order-book
- https://api-trading.coinswitch.co/futures/reference/get-trades
