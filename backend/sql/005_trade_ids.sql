-- Binance aggregate trade ID as a real column, so gap and duplicate checks do not parse
-- every raw payload. New inserts compute it from raw_payload. Parts written before this
-- column existed compute it on read until rewritten once with
--   ALTER TABLE orderflow.trades MATERIALIZE COLUMN agg_trade_id
-- (a one-off: it only adds the column to each part and leaves every other value as is).
ALTER TABLE orderflow.trades ADD COLUMN IF NOT EXISTS agg_trade_id UInt64 DEFAULT JSONExtractUInt(raw_payload, 'a') CODEC(Delta, ZSTD)
