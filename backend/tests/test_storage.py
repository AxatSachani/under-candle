import asyncio
from datetime import datetime, timezone
from decimal import Decimal

import app.storage as storage_module
from app.models import Trade


class FakeClickHouse:
    def __init__(self, failures: int) -> None:
        self.failures = failures
        self.batches: list[list] = []
        self.commands: list[str] = []

    def insert(self, table, batch, column_names) -> None:
        if self.failures:
            self.failures -= 1
            raise ConnectionError("clickhouse down")
        self.batches.append(list(batch))

    def command(self, statement):
        self.commands.append(statement)
        # Rollup backfill checks: report an empty snapshots table so nothing is copied.
        return 0 if statement.strip().startswith("SELECT count()") else None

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
        event_time=now, received_at=now, exchange="BINANCE_USDM", symbol="BTCUSDT",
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


def snapshot():
    from app.models import OrderBookSnapshot

    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    return OrderBookSnapshot(
        event_time=now, received_at=now, exchange="BINANCE_USDM", symbol="BTCUSDT",
        bids=((Decimal("76090.1"), Decimal("0.596")),), asks=((Decimal("76090.2"), Decimal("4.912")),),
        raw_payload="{}",
    )


def test_migrations_run_and_book_snapshots_are_stored_with_exact_levels(monkeypatch) -> None:
    async def run() -> None:
        storage, clickhouse, redis = make_storage(monkeypatch)
        await storage.start()
        await storage.save_book(snapshot())
        await storage.close()
        assert any("orderbook_snapshots" in statement for statement in clickhouse.commands)
        assert any("orderflow.trades" in statement for statement in clickhouse.commands)
        row = clickhouse.batches[0][0]
        assert row[4] == [Decimal("76090.1")] and row[7] == [Decimal("4.912")]
        assert storage.status()["orderbook"]["inserted"] == 1
        assert '"type":"book"' in redis.published[0]

    asyncio.run(run())


def test_full_book_queue_drops_and_counts_snapshots_without_blocking(monkeypatch) -> None:
    async def run() -> None:
        storage, _, _ = make_storage(monkeypatch)
        # Writers not started, so the queue only fills.
        for _ in range(storage_module.BOOK_QUEUE_SIZE + 3):
            await storage.save_book(snapshot())
        assert storage.status()["orderbook"]["dropped"] == 3
        assert storage.latest_book is not None

    asyncio.run(run())


def test_each_table_writer_uses_its_own_clickhouse_client(monkeypatch) -> None:
    # clickhouse-connect rejects concurrent queries within one client session.
    created = []

    def get_client(**_):
        created.append(FakeClickHouse(0))
        return created[-1]

    monkeypatch.setattr(storage_module.clickhouse_connect, "get_client", get_client)
    monkeypatch.setattr(storage_module.Redis, "from_url", lambda *_, **__: FakeRedis(False))
    storage = storage_module.Storage()
    clients = {id(storage.ch), id(storage.trades.client), id(storage.books.client)}
    assert len(clients) == 3


def test_backfilled_trades_are_stored_but_not_published_or_listened_to(monkeypatch) -> None:
    async def run() -> None:
        storage, clickhouse, redis = make_storage(monkeypatch)
        heard = []
        storage.trade_listeners.append(heard.append)
        await storage.start()
        await storage.save_trade(trade(), live=False)
        await storage.save_trade(trade())
        await storage.close()
        assert storage.status()["inserted"] == 2
        assert len(redis.published) == 1 and len(heard) == 1

    asyncio.run(run())


def test_a_failing_listener_does_not_stop_ingestion(monkeypatch) -> None:
    async def run() -> None:
        storage, _, redis = make_storage(monkeypatch)

        def broken(_trade) -> None:
            raise RuntimeError("listener bug")

        storage.trade_listeners.append(broken)
        await storage.start()
        await storage.save_trade(trade())
        await storage.close()
        assert storage.status()["inserted"] == 1 and storage.listener_errors == 1 and len(redis.published) == 1

    asyncio.run(run())
