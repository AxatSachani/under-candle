-- Derivatives data from Binance USD-M futures, beside the trades and order books.

-- Liquidations: Binance's forced (liquidation) orders, from the <symbol>@forceOrder stream.
-- side is the forced order's side: SELL = a long position was liquidated, BUY = a short.
-- Binance pushes at most one liquidation per symbol per second (the latest in each 1000 ms), and
-- has no history endpoint: stored totals are a lower bound, and nothing is recovered for a time
-- the recorder was down.
CREATE TABLE IF NOT EXISTS orderflow.liquidations
(
    event_time  DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    exchange    LowCardinality(String),
    symbol      LowCardinality(String),
    side        Enum8('BUY' = 1, 'SELL' = 2),
    price       Decimal(20, 8),
    avg_price   Decimal(20, 8),
    quantity    Decimal(20, 8),
    status      LowCardinality(String),
    raw_payload String
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange, symbol, event_time);

-- Mark price, index price and the current funding rate, once a second (<symbol>@markPrice@1s).
CREATE TABLE IF NOT EXISTS orderflow.mark_prices
(
    event_time        DateTime64(3, 'UTC'),
    exchange          LowCardinality(String),
    symbol            LowCardinality(String),
    mark_price        Decimal(20, 8),
    index_price       Decimal(20, 8),
    funding_rate      Decimal(16, 10),
    next_funding_time DateTime64(3, 'UTC')
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange, symbol, event_time);

-- Open interest in the base asset: polled every 10 s (source 'live'), and 5-minute history for
-- the last 30 days from Binance when the recorder starts (source 'history'). Re-imported rows
-- with the same key replace each other.
CREATE TABLE IF NOT EXISTS orderflow.open_interest
(
    event_time    DateTime64(3, 'UTC'),
    exchange      LowCardinality(String),
    symbol        LowCardinality(String),
    open_interest Decimal(24, 8),
    source        LowCardinality(String)
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange, symbol, source, event_time);

-- Funding settlements (every 8 h on most symbols): rate and mark price, live and from history.
CREATE TABLE IF NOT EXISTS orderflow.funding_settlements
(
    event_time   DateTime64(3, 'UTC'),
    exchange     LowCardinality(String),
    symbol       LowCardinality(String),
    funding_rate Decimal(16, 10),
    mark_price   Decimal(20, 8)
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (exchange, symbol, event_time);
