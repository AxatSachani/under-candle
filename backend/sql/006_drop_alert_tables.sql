-- Alert rules and events moved to Postgres (per user); the ClickHouse tables from the
-- removed 004_alerts.sql held only test data and are dropped.
DROP TABLE IF EXISTS orderflow.alert_rules;
DROP TABLE IF EXISTS orderflow.alert_events
