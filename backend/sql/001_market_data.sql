CREATE DATABASE IF NOT EXISTS orderflow;
CREATE TABLE IF NOT EXISTS orderflow.trades
(
 event_time DateTime64(3, 'UTC'),
 received_at DateTime64(3, 'UTC'),
 exchange LowCardinality(String),
 symbol LowCardinality(String),
 price Decimal(20,8),
 quantity Decimal(20,8),
 quote_quantity Decimal(24,8),
 aggressor_side Enum8('BUY'=1,'SELL'=2),
 buyer_is_maker UInt8,
 raw_payload String
)
ENGINE=MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange,symbol,event_time,price);
