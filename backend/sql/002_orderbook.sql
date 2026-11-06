-- Full top-of-book snapshots as published by the exchange (CoinSwitch: 25 levels per
-- side, ~5 per second). Levels are kept exactly (Decimal) as parallel arrays; the
-- original payload is retained. Rows are append-only and never rewritten.
CREATE TABLE IF NOT EXISTS orderflow.orderbook_snapshots
(
 event_time DateTime64(3, 'UTC'),
 received_at DateTime64(3, 'UTC'),
 exchange LowCardinality(String),
 symbol LowCardinality(String),
 bid_prices Array(Decimal(20,8)),
 bid_quantities Array(Decimal(20,8)),
 ask_prices Array(Decimal(20,8)),
 ask_quantities Array(Decimal(20,8)),
 raw_payload String CODEC(ZSTD(3))
)
ENGINE=MergeTree
PARTITION BY toYYYYMMDD(event_time)
ORDER BY (exchange, symbol, event_time);
