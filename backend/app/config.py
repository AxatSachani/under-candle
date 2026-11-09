from urllib.parse import urlsplit

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Placeholder secrets that are fine on a laptop and refused in production.
DEV_POSTGRES_PASSWORD = "orderflow_dev"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")
    # "development" or "production". Production refuses unsafe settings at startup.
    environment: str = "development"
    # The address users open (the gateway). Login redirects, cookies and the allowed
    # request origin are all derived from it.
    public_url: str = "http://localhost:3000"
    symbol: str = "BTCUSDT"
    # Exactly one process records the market (and evaluates alerts); API copies set it false.
    ingest_enabled: bool = True
    # The process's job, for metrics and logs (ingester, api, stream, research). Unset: derived
    # from INGEST_ENABLED and RESEARCH_PREWARM_ENABLED.
    role: str = ""
    # Keep closed days of research bars warm in the cache. Unset: the ingesting process does it.
    research_prewarm_enabled: bool | None = None
    default_interval: str = "5m"
    # Binance USD-M futures (public market data, no API key). Trades are served on the
    # /market endpoint and partial books on /public.
    binance_exchange: str = "BINANCE_USDM"
    binance_price_tick: str = "0.1"
    # Several symbols: "BTCUSDT:0.1,ETHUSDT:0.01" (symbol:price tick). The first is the default.
    # Unset: one market from SYMBOL and BINANCE_PRICE_TICK.
    binance_symbols: str = ""
    binance_trades_ws_url: str = "wss://fstream.binance.com/market/stream"
    binance_book_ws_url: str = "wss://fstream.binance.com/public/stream"
    binance_rest_url: str = "https://fapi.binance.com"
    # Liquidations, mark price and funding, open interest (providers/binance_derivatives.py).
    binance_derivatives_enabled: bool = True
    # Spot trades of the same symbols, for spot vs perpetual CVD (providers/binance_spot.py).
    binance_spot_enabled: bool = True
    binance_spot_ws_url: str = "wss://stream.binance.com:9443/stream"
    binance_spot_rest_url: str = "https://api.binance.com"
    binance_book_levels: int = 20
    binance_book_ms: int = 500
    # The whole local book is stored in $1 rows this often (heatmap/ladder at rows >= $1).
    binance_depth_store_seconds: int = 2
    # Missed trades are re-fetched by aggregate trade ID, but no further back than this.
    binance_backfill_max_hours: int = 12
    # Alert rules are evaluated by the ingesting backend only.
    alerts_enabled: bool = True
    redis_url: str = "redis://localhost:6379/0"
    clickhouse_host: str = "localhost"
    clickhouse_port: int = 8123
    clickhouse_user: str = "default"
    clickhouse_password: str = ""
    clickhouse_database: str = "orderflow"
    # API reads (charts, signals, research) go through this ClickHouse user when set: read-only,
    # with per-query thread, time and memory limits (deploy/clickhouse/users.d/api-reader.xml),
    # so heavy reads cannot starve the recorder's inserts. Unset: the main user.
    clickhouse_read_user: str = ""
    clickhouse_read_password: str = ""
    # At most this many ClickHouse reads at once per process; more wait their turn.
    clickhouse_read_concurrency: int = 8
    postgres_host: str = "localhost"
    postgres_port: int = 5432
    postgres_user: str = "orderflow"
    postgres_password: str = DEV_POSTGRES_PASSWORD
    postgres_db: str = "orderflow"
    # Google sign-in (OAuth 2.0 web client). The redirect URI registered in the Google
    # console must be {public_url}/api/v1/auth/google/callback.
    google_client_id: str = ""
    google_client_secret: str = ""
    session_days: int = 30
    # Optional private-beta gate: comma-separated emails and/or @domains. Empty = any
    # verified Google account.
    auth_allowed_emails: str = ""
    # Accounts that may open the status page (comma-separated emails), besides role 'admin'.
    admin_emails: str = ""
    # Research requests per user per minute (they scan up to months of trades).
    research_rate_per_minute: int = 20
    # Signs cached research bars in Redis; set it in production so every API process shares
    # the cache (empty = a random key per process).
    cache_signing_key: str = ""
    # Closed days of research bars kept warm in the cache: "interval:row size" pairs, and how far back.
    research_prewarm: str = "5m:1"
    research_prewarm_days: int = 30
    max_alert_rules_per_user: int = 100
    # Order book history retention in days (0 = keep everything), in two tiers: the raw
    # snapshots (top 20 every 500 ms, full depth in $1 rows every 2 s; ~150 MB/day) and their
    # 10 s rollups, which the heatmap reads for any range longer than a few minutes (~25 MB/day).
    # Trades are always kept; they can also be re-imported from Binance's archives. Order books
    # cannot be re-fetched, so anything dropped is gone.
    orderbook_retention_days: int = 0
    orderbook_rollup_retention_days: int = 0

    @property
    def production(self) -> bool:
        return self.environment == "production"

    @property
    def public_origin(self) -> str:
        parts = urlsplit(self.public_url)
        return f"{parts.scheme}://{parts.netloc}"

    @property
    def secure_cookies(self) -> bool:
        return self.public_url.startswith("https://")

    @property
    def google_redirect_uri(self) -> str:
        return f"{self.public_origin}/api/v1/auth/google/callback"

    @model_validator(mode="after")
    def production_is_safe(self) -> "Settings":
        if self.environment not in ("development", "production"):
            raise ValueError("ENVIRONMENT must be development or production")
        if self.production:
            problems = []
            if not self.public_url.startswith("https://"):
                problems.append("PUBLIC_URL must be https")
            if not self.google_client_id or not self.google_client_secret:
                problems.append("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required")
            if self.postgres_password in ("", DEV_POSTGRES_PASSWORD):
                problems.append("POSTGRES_PASSWORD must be set to a strong secret")
            if not self.clickhouse_password:
                problems.append("CLICKHOUSE_PASSWORD must be set")
            if self.clickhouse_read_user and not self.clickhouse_read_password:
                problems.append("CLICKHOUSE_READ_PASSWORD must be set when CLICKHOUSE_READ_USER is")
            if problems:
                raise ValueError("unsafe production settings: " + "; ".join(problems))
        return self


settings = Settings()
