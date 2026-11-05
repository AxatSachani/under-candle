import asyncio
from datetime import datetime, timezone
from decimal import Decimal

import app.storage as storage_module
from app.models import Trade


class FakeClickHouse:
    def __init__(self, failures: int) -> None:
        self.failures = failures
        self.batches: list[list] = []

    def insert(self, table, batch, column_names) -> None:
        if self.failures:
            self.failures -= 1
            raise ConnectionError("clickhouse down")
        self.batches.append(list(batch))

    def close(self) -> None:
        pass


class FakeRedis:
    def __init__(self, fail: bool) -> None:
        self.fail = fail
        self.published: list[str] = []

    async def publish(self, channel, message) -> None:
        if self.fail:
            raise ConnectionError("redis down")
        self.published.append(message)

    async def aclose(self) -> None:
        pass


def make_storage(monkeypatch, *, insert_failures: int = 0, redis_fails: bool = False):
    clickhouse = FakeClickHouse(insert_failures)
    redis = FakeRedis(redis_fails)
    monkeypatch.setattr(storage_module.clickhouse_connect, "get_client", lambda **_: clickhouse)
    monkeypatch.setattr(storage_module.Redis, "from_url", lambda *_, **__: redis)

    real_sleep = asyncio.sleep

    async def no_sleep(_seconds: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(storage_module.asyncio, "sleep", no_sleep)
    return storage_module.Storage(), clickhouse, redis


def trade() -> Trade:
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    return Trade(
        event_time=now, received_at=now, exchange="EXCHANGE_2", symbol="BTCUSDT",
        price=Decimal("80000.1"), quantity=Decimal("0.004"), quote_quantity=Decimal("320.0004"),
        aggressor_side="BUY", buyer_is_maker=False, raw_payload="{}",
    )


def test_redis_outage_does_not_block_persistence(monkeypatch) -> None:
    async def run() -> None:
        storage, clickhouse, _ = make_storage(monkeypatch, redis_fails=True)
        await storage.start()
        await storage.save_trade(trade())
        await storage.close()
        assert storage.status()["publish_failures"] == 1
        assert storage.status()["inserted"] == 1
        assert clickhouse.batches[0][0][4] == Decimal("80000.1")

    asyncio.run(run())


def test_failed_insert_is_retried_until_it_succeeds(monkeypatch) -> None:
    async def run() -> None:
        storage, clickhouse, redis = make_storage(monkeypatch, insert_failures=3)
        await storage.start()
        await storage.save_trade(trade())
        await storage.save_trade(trade())
        await storage.close()
        status = storage.status()
        assert status["insert_failures"] == 3
        assert status["inserted"] == 2
        assert status["unpersisted_on_shutdown"] == 0
        assert sum(len(batch) for batch in clickhouse.batches) == 2
        assert len(redis.published) == 2

    asyncio.run(run())


def test_shutdown_reports_trades_it_could_not_persist(monkeypatch) -> None:
    async def run() -> None:
        storage, clickhouse, _ = make_storage(monkeypatch, insert_failures=10_000)
        await storage.start()
        await storage.save_trade(trade())
        await storage.close()
        assert clickhouse.batches == []
        assert storage.status()["unpersisted_on_shutdown"] == 1
        assert storage.status()["last_insert_error"] == "clickhouse down"

    asyncio.run(run())
