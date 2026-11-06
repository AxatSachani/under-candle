-- 10-second rollups of orderbook_snapshots for the heatmap. Derived data only: raw
-- snapshots are never changed. Each heatmap slice is a whole number of 10 s buckets, so
-- mean resting quantity = sum(quantity_sum) / sum(snapshots) is exact.
-- Existing snapshots are backfilled once by the backend at startup (before ingestion
-- starts, so nothing is counted twice); new inserts flow through the materialized views.
CREATE TABLE IF NOT EXISTS orderflow.orderbook_levels_10s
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

CREATE TABLE IF NOT EXISTS orderflow.orderbook_snapshots_10s
(
 bucket DateTime('UTC'),
 exchange LowCardinality(String),
 symbol LowCardinality(String),
 snapshots UInt64
)
ENGINE=SummingMergeTree
PARTITION BY toYYYYMMDD(bucket)
ORDER BY (exchange, symbol, bucket);

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.orderbook_bid_levels_10s_mv TO orderflow.orderbook_levels_10s AS
SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, 'bid' AS side,
       level.1 AS price, toDecimal128(sum(level.2), 8) AS quantity_sum
FROM orderflow.orderbook_snapshots
ARRAY JOIN arrayZip(bid_prices, bid_quantities) AS level
GROUP BY bucket, exchange, symbol, price;

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.orderbook_ask_levels_10s_mv TO orderflow.orderbook_levels_10s AS
SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, 'ask' AS side,
       level.1 AS price, toDecimal128(sum(level.2), 8) AS quantity_sum
FROM orderflow.orderbook_snapshots
ARRAY JOIN arrayZip(ask_prices, ask_quantities) AS level
GROUP BY bucket, exchange, symbol, price;

CREATE MATERIALIZED VIEW IF NOT EXISTS orderflow.orderbook_snapshots_10s_mv TO orderflow.orderbook_snapshots_10s AS
SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, count() AS snapshots
FROM orderflow.orderbook_snapshots
GROUP BY bucket, exchange, symbol;
