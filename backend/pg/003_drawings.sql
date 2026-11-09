-- Chart drawings (horizontal lines, trend lines, boxes), one JSON list per user and market.
-- Points are times (ms) and prices, so drawings stay put across intervals and row sizes.
CREATE TABLE user_drawings (
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    exchange   text NOT NULL,
    symbol     text NOT NULL,
    drawings   jsonb NOT NULL DEFAULT '[]'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, exchange, symbol)
);
