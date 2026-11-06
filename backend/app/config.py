from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")
    symbol: str = "BTCUSDT"
    ingest_enabled: bool = True
    default_interval: str = "5m"
    # Binance USD-M futures (public market data, no API key). Trades are served on the
    # /market endpoint and partial books on /public.
    binance_exchange: str = "BINANCE_USDM"
    binance_price_tick: str = "0.1"
    binance_trades_ws_url: str = "wss://fstream.binance.com/market/stream"
    binance_book_ws_url: str = "wss://fstream.binance.com/public/stream"
    binance_rest_url: str = "https://fapi.binance.com"
    binance_book_levels: int = 20
    binance_book_ms: int = 500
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
    # Comma-separated browser origins allowed to call the API.
    cors_origins: str = "http://localhost:3000"

settings = Settings()
