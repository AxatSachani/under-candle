-- Pulled walls: large resting orders near price that disappeared as price approached, without
-- being traded (app/providers/pulled_walls.py). Detected live by the recorder from its full local
-- order book and the trades; nothing is detected for a time it was down or its book out of sync.
-- Each row is the evidence (size before and after, how long it rested, distances, what traded),
-- not a verdict: a pulled order can be spoofing or a trader changing their mind.
-- side: the book side the wall rested on. row_price: the row's lower price (row_size wide).
-- rules: the detector's rule version, so events from different thresholds are never mixed up.
CREATE TABLE IF NOT EXISTS orderflow.pulled_walls
(
    event_time          DateTime64(3, 'UTC'),
    exchange            LowCardinality(String),
    symbol              LowCardinality(String),
    side                Enum8('bid' = 1, 'ask' = 2),
    row_price           Decimal(20, 8),
    row_size            Decimal(20, 8),
    size_before         Decimal(20, 8),
    size_after          Decimal(20, 8),
    rested_ms           UInt32,
    distance_bps        Float32,
    formed_distance_bps Float32,
    traded              Decimal(20, 8),
    mid_price           Decimal(20, 8),
    rules               LowCardinality(String)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange, symbol, event_time);
