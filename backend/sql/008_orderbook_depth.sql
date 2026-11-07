-- Full-depth order book (the local book kept from a snapshot plus diff events), stored every
-- few seconds grouped into $1 price rows: quantity per row = sum of all levels in
-- [row, row + $1). Used for the heatmap, ladder and depth at row sizes of $1 and above;
-- orderbook_snapshots keeps the exact top-20 levels every 500 ms for finer rows.
-- 10 s rollups mirror 003_orderbook_rollup.sql. Derived data only.
CREATE TABLE IF NOT EXISTS orderflow.orderbook_depth
(
 event_time DateTime64(3, 'UTC'),
 received_at DateTime64(3, 'UTC'),
 exchange LowCardinality(String),
 symbol LowCardinality(String),
 bid_prices Array(Decimal(20,8)) CODEC(ZSTD(3)),
 bid_quantities Array(Decimal(38,8)) CODEC(ZSTD(3)),
 ask_prices Array(Decimal(20,8)) CODEC(ZSTD(3)),
 ask_quantities Array(Decimal(38,8)) CODEC(ZSTD(3))
)
ENGINE=MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange, symbol, event_time);

CREATE TABLE IF NOT EXISTS orderflow.orderbook_depth_levels_10s
(
 bucket DateTime('UTC'),
 exchange LowCardinality(String),
 symbol LowCardinality(String),
 side Enum8('bid'=1,'ask'=2),
 price Decimal(20,8),
 quantity_sum Decimal(38,8)
)
ENGINE=SummingMergeTree
PARTITION BY toYYYYMMDD(bucket)
ORDER BY (exchange, symbol, bucket, side, price);

CREATE TABLE IF NOT EXISTS orderflow.orderbook_depth_snapshots_10s
(
 bucket DateTime('UTC'),
 exchange LowCardinality(String),
 symbol LowCardinality(String),
 snapshots UInt64
)
ENGINE=SummingMergeTree
PARTITION BY toYYYYMMDD(bucket)
ORDER BY (exchange, symbol, bucket);

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.orderbook_depth_bid_levels_10s_mv TO orderflow.orderbook_depth_levels_10s AS
SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, 'bid' AS side,
       level.1 AS price, toDecimal128(sum(level.2), 8) AS quantity_sum
FROM orderflow.orderbook_depth
ARRAY JOIN arrayZip(bid_prices, bid_quantities) AS level
GROUP BY bucket, exchange, symbol, price;

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.orderbook_depth_ask_levels_10s_mv TO orderflow.orderbook_depth_levels_10s AS
SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, 'ask' AS side,
       level.1 AS price, toDecimal128(sum(level.2), 8) AS quantity_sum
FROM orderflow.orderbook_depth
ARRAY JOIN arrayZip(ask_prices, ask_quantities) AS level
GROUP BY bucket, exchange, symbol, price;

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.orderbook_depth_snapshots_10s_mv TO orderflow.orderbook_depth_snapshots_10s AS
SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, count() AS snapshots
FROM orderflow.orderbook_depth
GROUP BY bucket, exchange, symbol
