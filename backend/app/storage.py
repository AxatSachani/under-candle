import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import orjson
import clickhouse_connect
from redis.asyncio import Redis
from .config import settings
from .models import OrderBookSnapshot, Trade

logger = logging.getLogger("orderflow.storage")

TRADE_COLUMNS = [
    "event_time", "received_at", "exchange", "symbol", "price",
    "quantity", "quote_quantity", "aggressor_side",
    "buyer_is_maker", "raw_payload"
]
BOOK_COLUMNS = [
    "event_time", "received_at", "exchange", "symbol",
    "bid_prices", "bid_quantities", "ask_prices", "ask_quantities", "raw_payload",
]
# Kept for callers that predate order book storage.
COLUMNS = TRADE_COLUMNS
BATCH_SIZE = 500
QUEUE_SIZE = 50_000
# ~7 snapshots/s across both markets: this is several minutes of buffer.
BOOK_QUEUE_SIZE = 4_000
MAX_RETRY_DELAY = 30
# Once shutdown has begun, give a failing ClickHouse this many attempts before
# reporting the batch as unpersisted (instead of blocking shutdown forever).
SHUTDOWN_INSERT_ATTEMPTS = 5
SQL_DIR = Path(__file__).resolve().parent.parent / "sql"


@dataclass
class TableWriter:
    """Batches rows from a bounded queue into one ClickHouse table, retrying failed batches."""

    table: str
    columns: list[str]
    queue: asyncio.Queue
    # Each writer owns its client: a clickhouse-connect client is one session, and
    # concurrent queries in one session are rejected.
    client: object
    inserted: int = 0
    insert_failures: int = 0
    unpersisted_on_shutdown: int = 0
    last_insert_at: datetime | None = None
    last_insert_error: str | None = None
    task: asyncio.Task | None = field(default=None, repr=False)

    def status(self) -> dict[str, object]:
        return {
            "queue_depth": self.queue.qsize(),
            "queue_capacity": self.queue.maxsize,
            "inserted": self.inserted,
            "insert_failures": self.insert_failures,
            "unpersisted_on_shutdown": self.unpersisted_on_shutdown,
            "last_insert_at": self.last_insert_at.isoformat() if self.last_insert_at else None,
            "last_insert_error": self.last_insert_error,
        }


def new_clickhouse_client():
    return clickhouse_connect.get_client(
        host=settings.clickhouse_host, port=settings.clickhouse_port,
        username=settings.clickhouse_user, password=settings.clickhouse_password,
        database=settings.clickhouse_database,
    )


class Storage:
    def __init__(self):
        # Used for schema migrations only; each table writer has its own client.
        self.ch = new_clickhouse_client()
        self.redis = Redis.from_url(settings.redis_url, decode_responses=True)
        self.trades = TableWriter("trades", TRADE_COLUMNS, asyncio.Queue(maxsize=QUEUE_SIZE), new_clickhouse_client())
        self.books = TableWriter(
            "orderbook_snapshots", BOOK_COLUMNS, asyncio.Queue(maxsize=BOOK_QUEUE_SIZE), new_clickhouse_client()
        )
        # Kept as the trade queue for existing callers and tests.
        self.queue = self.trades.queue
        self.running = False
        self.queued = 0
        self.publish_failures = 0
        self.last_publish_error: str | None = None
        self.books_queued = 0
        self.books_dropped = 0
        self.latest_book: OrderBookSnapshot | None = None
        self.latest_books: dict[tuple[str, str], OrderBookSnapshot] = {}
        # Called synchronously with each stored trade (e.g. the alert engine); must be fast.
        self.trade_listeners: list[Callable[[Trade], None]] = []
        self.listener_errors = 0

    def apply_migrations(self) -> None:
        """Run the idempotent CREATE ... IF NOT EXISTS statements in backend/sql, in file order."""
        for path in sorted(SQL_DIR.glob("*.sql")):
            text = "\n".join(line for line in path.read_text().splitlines() if not line.strip().startswith("--"))
            for statement in (part.strip() for part in text.split(";")):
                if statement:
                    self.ch.command(statement)
            logger.info("Applied schema %s", path.name)

    def backfill_rollups(self) -> None:
        """Fill the 10 s order book rollups from existing snapshots, once.

        Runs at startup before any writer or feed starts, so no snapshot can arrive through
        the materialized views while this copies history (which would count it twice). If a
        previous backfill was interrupted (counts table still empty), the derived levels
        table is cleared and rebuilt; raw snapshots are never touched.
        """
        if int(self.ch.command("SELECT count() FROM orderbook_snapshots_10s")) > 0:
            return
        if int(self.ch.command("SELECT count() FROM orderbook_snapshots")) == 0:
            return
        logger.info("Backfilling 10 s order book rollups from stored snapshots")
        self.ch.command("TRUNCATE TABLE orderbook_levels_10s")
        for side, prices, quantities in (("bid", "bid_prices", "bid_quantities"), ("ask", "ask_prices", "ask_quantities")):
            self.ch.command(
                f"""
                INSERT INTO orderbook_levels_10s
                SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, '{side}' AS side,
                       level.1 AS price, toDecimal128(sum(level.2), 8) AS quantity_sum
                FROM orderbook_snapshots
                ARRAY JOIN arrayZip({prices}, {quantities}) AS level
                GROUP BY bucket, exchange, symbol, price
                """
            )
        # Counts last: a non-empty counts table marks the backfill as complete.
        self.ch.command(
            """
            INSERT INTO orderbook_snapshots_10s
            SELECT toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket, exchange, symbol, count() AS snapshots
            FROM orderbook_snapshots
            GROUP BY bucket, exchange, symbol
            """
        )
        logger.info("Order book rollup backfill complete")

    async def start(self):
        await asyncio.to_thread(self.apply_migrations)
        await asyncio.to_thread(self.backfill_rollups)
        self.running = True
        self.trades.task = asyncio.create_task(self._writer(self.trades))
        self.books.task = asyncio.create_task(self._writer(self.books))

    async def _publish(self, channel: str, message: str) -> None:
        # Live fanout is best effort: rows are already queued for ClickHouse, so a
        # Redis outage only affects live subscribers and must not stop ingestion.
        try:
            await self.redis.publish(channel, message)
        except Exception as exc:
            self.publish_failures += 1
            self.last_publish_error = str(exc)
            if self.publish_failures == 1 or self.publish_failures % 1000 == 0:
                logger.warning("Redis publish failed (%d failures so far): %s", self.publish_failures, exc)

    async def save_trade(self, trade: Trade, *, live: bool = True):
        """Queue a trade for ClickHouse. `live=False` (re-fetched history) stores it without
        publishing it to live subscribers or listeners, which expect trades as they happen."""
        row = [
            trade.event_time, trade.received_at, trade.exchange, trade.symbol,
            trade.price, trade.quantity, trade.quote_quantity,
            trade.aggressor_side, int(trade.buyer_is_maker), trade.raw_payload
        ]
        # Bounded queue applies backpressure instead of silently dropping ticks.
        await self.trades.queue.put(row)
        self.queued += 1
        if not live:
            return
        for listener in self.trade_listeners:
            try:
                listener(trade)
            except Exception:
                self.listener_errors += 1
                if self.listener_errors == 1 or self.listener_errors % 1000 == 0:
                    logger.exception("Trade listener failed (%d failures so far)", self.listener_errors)
        await self._publish(f"trades:{trade.exchange}:{trade.symbol}", orjson.dumps(trade.wire()).decode())

    async def save_book(self, book: OrderBookSnapshot):
        self.latest_book = book
        self.latest_books[(book.exchange, book.symbol)] = book
        row = [
            book.event_time, book.received_at, book.exchange, book.symbol,
            [price for price, _ in book.bids], [quantity for _, quantity in book.bids],
            [price for price, _ in book.asks], [quantity for _, quantity in book.asks],
            book.raw_payload,
        ]
        # Unlike trades, a snapshot is superseded ~200 ms later, so under sustained
        # backpressure it is dropped (and counted) rather than stalling the feed.
        try:
            self.books.queue.put_nowait(row)
            self.books_queued += 1
        except asyncio.QueueFull:
            self.books_dropped += 1
            if self.books_dropped == 1 or self.books_dropped % 1000 == 0:
                logger.warning("Order book queue full; %d snapshots dropped so far", self.books_dropped)
        await self._publish(f"book:{book.exchange}:{book.symbol}", orjson.dumps(book.wire()).decode())

    async def _insert_with_retry(self, writer: TableWriter, batch: list[list]) -> bool:
        attempt = 0
        while True:
            try:
                await asyncio.to_thread(writer.client.insert, writer.table, batch, column_names=writer.columns)
                writer.inserted += len(batch)
                writer.last_insert_at = datetime.now(timezone.utc)
                if writer.last_insert_error:
                    logger.info("ClickHouse insert into %s recovered after %d failed attempt(s)", writer.table, attempt)
                    writer.last_insert_error = None
                return True
            except Exception as exc:
                attempt += 1
                writer.insert_failures += 1
                writer.last_insert_error = str(exc)
                logger.exception("ClickHouse insert of %d rows into %s failed (attempt %d)", len(batch), writer.table, attempt)
                if not self.running and attempt >= SHUTDOWN_INSERT_ATTEMPTS:
                    return False
                await asyncio.sleep(min(2 * attempt, MAX_RETRY_DELAY))

    async def _writer(self, writer: TableWriter):
        queue = writer.queue
        while self.running or not queue.empty():
            batch = []
            try:
                first = await asyncio.wait_for(queue.get(), timeout=1.0)
                batch.append(first)
            except asyncio.TimeoutError:
                continue

            while len(batch) < BATCH_SIZE:
                try:
                    batch.append(queue.get_nowait())
                except asyncio.QueueEmpty:
                    break

            # Retry the same batch; never mark it complete on a failed insert.
            if not await self._insert_with_retry(writer, batch):
                remaining = len(batch) + queue.qsize()
                writer.unpersisted_on_shutdown += remaining
                logger.error(
                    "Shutting down with %d rows NOT persisted to %s: %s",
                    remaining, writer.table, writer.last_insert_error,
                )
                return
            for _ in batch:
                queue.task_done()

    def status(self) -> dict[str, object]:
        trades = self.trades.status()
        return {
            # Trade fields stay at the top level for existing consumers.
            **trades,
            "queued": self.queued,
            "publish_failures": self.publish_failures,
            "last_publish_error": self.last_publish_error,
            "orderbook": {
                **self.books.status(),
                "queued": self.books_queued,
                "dropped": self.books_dropped,
                "latest_event_time": self.latest_book.event_time.isoformat() if self.latest_book else None,
            },
        }

    async def close(self):
        self.running = False
        for writer in (self.trades, self.books):
            if writer.task:
                await writer.task
        await self.redis.aclose()
        for clickhouse in (self.ch, self.trades.client, self.books.client):
            await asyncio.to_thread(clickhouse.close)
