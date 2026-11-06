-- Alert rules (small, edited in place: the highest version of each id wins) and the
-- append-only history of alerts that fired. Neither table touches market data.
CREATE TABLE IF NOT EXISTS orderflow.alert_rules
(
 id String,
 version UInt64,
 deleted UInt8,
 updated_at DateTime64(3, 'UTC'),
 definition String
)
ENGINE=ReplacingMergeTree(version)
ORDER BY id;

CREATE TABLE IF NOT EXISTS orderflow.alert_events
(
 id String,
 rule_id String,
 rule_name String,
 fired_at DateTime64(3, 'UTC'),
 event_time DateTime64(3, 'UTC'),
 exchange LowCardinality(String),
 symbol LowCardinality(String),
 kind LowCardinality(String),
 message String,
 details String
)
ENGINE=MergeTree
PARTITION BY toYYYYMM(fired_at)
ORDER BY (fired_at, rule_id);
