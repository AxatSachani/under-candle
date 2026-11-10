-- Iceberg candidates (app/providers/icebergs.py): episodes at one exact price where taker orders
-- filled more than the order book showed there just before (from the recorder's 100 ms depth
-- diffs, which are not stored, so this cannot be rebuilt later). Recorded with all their evidence
-- above a small floor; what counts as an iceberg is decided when reading, so thresholds can be
-- calibrated on these rows. Nothing is detected while the recorder is down or its book rebuilding.
-- side: the book side that absorbed the trades. hidden: filled beyond what was shown.
-- shown_max: the most shown at the price just before any of its trades. outcome: held, or broken
-- (price traded through). rules: the detector's settings version.
CREATE TABLE IF NOT EXISTS orderflow.iceberg_candidates
(
    event_time    DateTime64(3, 'UTC'),
    start_time    DateTime64(3, 'UTC'),
    exchange      LowCardinality(String),
    symbol        LowCardinality(String),
    side          Enum8('bid' = 1, 'ask' = 2),
    price         Decimal(20, 8),
    traded        Decimal(20, 8),
    hidden        Decimal(20, 8),
    shown_max     Decimal(20, 8),
    hidden_trades UInt32,
    trades        UInt32,
    outcome       Enum8('held' = 1, 'broken' = 2),
    rules         LowCardinality(String)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange, symbol, event_time);
