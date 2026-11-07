-- Per-minute rollups of trades, kept current by materialized views on every insert (live
-- trades, ID backfills and archive imports alike). Derived data only: raw trades are never
-- changed. Any interval of whole minutes and any row size that is a whole number of ticks
-- can be computed from them exactly; partial minutes at a range edge come from raw trades.
-- Existing trades are copied in once by the backend at startup (before ingestion starts)
-- and checked against the raw totals; until then queries use raw trades only.
CREATE TABLE IF NOT EXISTS orderflow.footprint_1m
(
    minute DateTime('UTC'),
    exchange LowCardinality(String),
    symbol LowCardinality(String),
    price Decimal(20, 8),
    bid_qty Decimal(38, 8),
    ask_qty Decimal(38, 8),
    bid_trades UInt64,
    ask_trades UInt64
)
ENGINE = SummingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (exchange, symbol, minute, price);

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.footprint_1m_mv TO orderflow.footprint_1m AS
SELECT toStartOfMinute(event_time) AS minute, exchange, symbol, price,
       toDecimal128(sumIf(quantity, aggressor_side = 'SELL'), 8) AS bid_qty,
       toDecimal128(sumIf(quantity, aggressor_side = 'BUY'), 8) AS ask_qty,
       countIf(aggressor_side = 'SELL') AS bid_trades,
       countIf(aggressor_side = 'BUY') AS ask_trades
FROM orderflow.trades
GROUP BY minute, exchange, symbol, price;

-- Open and close follow trade order: (event time, aggregate trade ID), so trades sharing a
-- millisecond are ordered by ID instead of arbitrarily.
CREATE TABLE IF NOT EXISTS orderflow.bars_1m
(
    minute DateTime('UTC'),
    exchange LowCardinality(String),
    symbol LowCardinality(String),
    open AggregateFunction(argMin, Decimal(20, 8), Tuple(DateTime64(3, 'UTC'), UInt64)),
    high SimpleAggregateFunction(max, Decimal(20, 8)),
    low SimpleAggregateFunction(min, Decimal(20, 8)),
    close AggregateFunction(argMax, Decimal(20, 8), Tuple(DateTime64(3, 'UTC'), UInt64)),
    trades SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (exchange, symbol, minute);

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.bars_1m_mv TO orderflow.bars_1m AS
SELECT toStartOfMinute(event_time) AS minute, exchange, symbol,
       argMinState(price, (event_time, agg_trade_id)) AS open,
       max(price) AS high,
       min(price) AS low,
       argMaxState(price, (event_time, agg_trade_id)) AS close,
       count() AS trades
FROM orderflow.trades
GROUP BY minute, exchange, symbol;

-- Marks derived tables whose one-off backfill completed and was verified.
CREATE TABLE IF NOT EXISTS orderflow.rollup_state
(
    name String,
    completed_at DateTime64(3, 'UTC'),
    detail String
)
ENGINE = ReplacingMergeTree(completed_at)
ORDER BY name
