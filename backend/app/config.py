from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")
    symbol: str = "BTCUSDT"
    exchange: str = "EXCHANGE_2"
    ingest_enabled: bool = True
    price_tick: str = "0.1"
    default_interval: str = "5m"
    coinswitch_ws_url: str = "https://ws.coinswitch.co"
    coinswitch_namespace: str = "/exchange_2"
    coinswitch_socket_path: str = "/pro/realtime-rates-socket/futures/exchange_2"
    redis_url: str = "redis://localhost:6379/0"
    clickhouse_host: str = "localhost"
    clickhouse_port: int = 8123
    clickhouse_user: str = "default"
    clickhouse_password: str = ""
    clickhouse_database: str = "orderflow"
    # Comma-separated browser origins allowed to call the API.
    cors_origins: str = "http://localhost:3000"

settings = Settings()
