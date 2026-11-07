-- Accounts, sessions and per-user data. Market data stays in ClickHouse.

CREATE TABLE users (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    google_sub    text NOT NULL UNIQUE,
    email         text NOT NULL,
    email_lower   text GENERATED ALWAYS AS (lower(email)) STORED,
    name          text NOT NULL DEFAULT '',
    picture_url   text NOT NULL DEFAULT '',
    role          text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_email_lower ON users (email_lower);

-- Only a SHA-256 hash of each session token is stored; the token lives in an HttpOnly cookie.
CREATE TABLE sessions (
    token_hash   bytea PRIMARY KEY,
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL,
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    user_agent   text NOT NULL DEFAULT '',
    ip           text NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- Terminal preferences (interval, row size, layers, panes, thresholds...), one JSON document per user.
CREATE TABLE user_settings (
    user_id    uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    settings   jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alert_rules (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    version    integer NOT NULL DEFAULT 1,
    definition jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX alert_rules_user ON alert_rules (user_id);

CREATE TABLE alert_events (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    rule_id    uuid REFERENCES alert_rules (id) ON DELETE SET NULL,
    rule_name  text NOT NULL DEFAULT '',
    fired_at   timestamptz NOT NULL,
    event_time timestamptz NOT NULL,
    exchange   text NOT NULL,
    symbol     text NOT NULL,
    kind       text NOT NULL,
    message    text NOT NULL,
    details    jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX alert_events_user_fired ON alert_events (user_id, fired_at DESC);

-- Saved research runs: the request and its summary (trades are recomputed on demand).
CREATE TABLE backtest_runs (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name       text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    request    jsonb NOT NULL,
    summary    jsonb NOT NULL
);
CREATE INDEX backtest_runs_user ON backtest_runs (user_id, created_at DESC);
