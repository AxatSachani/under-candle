import asyncio
from datetime import datetime, timezone
from decimal import Decimal

import orjson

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
        # Rollup backfill checks: trade rollups are already verified, and the snapshots table
        # is empty, so nothing is copied.
        if "rollup_state" in statement:
            return 1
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


def test_bar_cache_rejects_tampered_or_stale_entries() -> None:
    from app import bar_cache

    sealed = bar_cache.seal((10, "2.5"), ["bars"])
    assert bar_cache.unseal(sealed, (10, "2.5")) == ["bars"]
    assert bar_cache.unseal(sealed, (11, "2.6")) is None, "new trades for the day invalidate it"
    tampered = sealed[:-1] + bytes([sealed[-1] ^ 1])
    assert bar_cache.unseal(tampered, (10, "2.5")) is None, "a modified entry is never unpickled"
    assert bar_cache.unseal(b"junk", (10, "2.5")) is None


def test_only_days_that_ended_are_cacheable() -> None:
    from datetime import date, datetime, timezone

    from app import bar_cache

    now = datetime(2026, 11, 7, 0, 3, tzinfo=timezone.utc)  # 3 minutes after midnight
    first = int(datetime(2026, 11, 5, 12, tzinfo=timezone.utc).timestamp())
    end = int(now.timestamp())
    assert bar_cache.closed_days(first, end, now) == [date(2026, 11, 5)], "11-06 ended under 5 minutes ago"
    assert bar_cache.closed_days(first, end, datetime(2026, 11, 7, 0, 6, tzinfo=timezone.utc)) == [date(2026, 11, 5), date(2026, 11, 6)]


def test_cached_bars_decode_to_exactly_the_built_bars() -> None:
    from datetime import datetime, timezone
    from decimal import Decimal

    from app import bar_cache
    from app.footprint import PriceLevel, build_bar

    start = datetime(2026, 11, 5, 10, 0, tzinfo=timezone.utc)
    levels = [PriceLevel(7_500_000_000_000 + i * 100_000_000, Decimal(f"{i * 0.731:.8f}").quantize(Decimal("0.00000001")), Decimal(f"{(9 - i) * 1.137:.8f}").quantize(Decimal("0.00000001"))) for i in range(10)]
    bars = [build_bar(start, levels, price_step_units=100_000_000), build_bar(start.replace(minute=5), [], price_step_units=100_000_000)]
    stats = {start: (Decimal("75000.10000000"), Decimal("75009.00000000"), Decimal("74999.90000000"), Decimal("75003.20000000"), 42)}
    decoded_bars, decoded_stats = bar_cache.decode_day(bar_cache.encode_day(bars, stats))
    assert decoded_bars == bars and decoded_stats == stats
    # Same exponent as ClickHouse Decimal(38, 8), so text output is unchanged too.
    assert [str(level.bid) for level in decoded_bars[0].levels] == [str(level.bid) for level in bars[0].levels]
    assert any(level.buy_imbalance or level.sell_imbalance for level in decoded_bars[0].levels)


def test_order_book_retention_has_separate_tiers_for_raw_snapshots_and_rollups(monkeypatch) -> None:
    from types import SimpleNamespace
    from app import storage as storage_module

    commands: list[str] = []
    fake = SimpleNamespace(
        ch=SimpleNamespace(command=commands.append),
        RAW_BOOK_TABLES=storage_module.Storage.RAW_BOOK_TABLES,
        BOOK_ROLLUP_TABLES=storage_module.Storage.BOOK_ROLLUP_TABLES,
    )
    monkeypatch.setattr(storage_module.settings, "orderbook_retention_days", 7)
    monkeypatch.setattr(storage_module.settings, "orderbook_rollup_retention_days", 0)
    storage_module.Storage.apply_retention(fake)
    assert "ALTER TABLE orderbook_snapshots MODIFY TTL toDateTime(event_time) + INTERVAL 7 DAY" in commands
    assert "ALTER TABLE orderbook_depth MODIFY TTL toDateTime(event_time) + INTERVAL 7 DAY" in commands
    assert "ALTER TABLE orderbook_levels_10s REMOVE TTL" in commands
    assert not any("trades" in command for command in commands)


class ContextClickHouse(FakeClickHouse):
    """A client with clickhouse-connect's reusable insert context."""

    def __init__(self, failures: int) -> None:
        super().__init__(failures)
        self.contexts: list[str] = []

    def create_insert_context(self, table, column_names):
        self.contexts.append(table)
        return type("Context", (), {"data": None, "table": table})()

    def data_insert(self, context) -> None:
        if self.failures:
            self.failures -= 1
            raise ConnectionError("clickhouse down")
        self.batches.append(list(context.data))
        context.data = None


def test_rows_arriving_within_the_flush_window_go_out_as_one_insert_through_one_context(monkeypatch) -> None:
    async def run() -> None:
        clickhouse = ContextClickHouse(failures=1)
        monkeypatch.setattr(storage_module.clickhouse_connect, "get_client", lambda **_: clickhouse)
        monkeypatch.setattr(storage_module.Redis, "from_url", lambda *_, **__: FakeRedis(False))
        real_sleep = asyncio.sleep
        # The flush wait is real (scaled down); retry backoffs are skipped.
        monkeypatch.setattr(storage_module.asyncio, "sleep", lambda seconds: real_sleep(0.05 if seconds == 0.05 else 0))
        store = storage_module.Storage()
        store.trades.flush_seconds = 0.05
        await store.start()
        for _ in range(3):
            await store.save_trade(trade())
        await real_sleep(0.3)
        for _ in range(2):
            await store.save_trade(trade())
        await real_sleep(0.3)
        await store.close()
        # The first insert failed once and was retried with a fresh context: the three rows that
        # arrived together are one batch, the later two another.
        assert [len(batch) for batch in clickhouse.batches] == [3, 2]
        assert store.trades.insert_failures == 1
        # One context for the first attempt, a fresh one after the failure, then reused: no
        # per-insert DESCRIBE.
        assert clickhouse.contexts.count("trades") == 2

    asyncio.run(run())


def test_data_changed_waits_until_the_backfilled_trades_are_stored(monkeypatch) -> None:
    async def run() -> None:
        storage, clickhouse, redis = make_storage(monkeypatch)
        storage.trades.flush_seconds = 0
        await storage.start()
        for _ in range(4):
            await storage.save_trade(trade(), live=False)
        mark = storage.trades_mark()
        assert mark == 4
        assert await storage.wait_trades_stored(mark, timeout=5)
        assert sum(len(batch) for batch in clickhouse.batches) >= 4
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        await storage.publish_data_changed("BINANCE_USDM", "BTCUSDT", start, start, "backfill")
        message = orjson.loads(redis.published[-1])
        assert message == {"type": "data_changed", "exchange": "BINANCE_USDM", "symbol": "BTCUSDT", "start": start.isoformat(), "end": start.isoformat(), "reason": "backfill"}
        await storage.close()

    asyncio.run(run())


def test_waiting_for_stored_trades_gives_up_after_the_timeout(monkeypatch) -> None:
    async def run() -> None:
        storage, _, _ = make_storage(monkeypatch)
        # Nothing is ever inserted (the writer is not running): the wait ends at the timeout.
        assert not await storage.wait_trades_stored(1, timeout=0.05)

    asyncio.run(run())
