import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Callable

import orjson
import clickhouse_connect
from redis.asyncio import Redis
from .config import settings
from .models import Liquidation, MarkPrice, OrderBookSnapshot, Trade
from .providers.icebergs import ICEBERG_COLUMNS, IcebergCandidate
from .providers.pulled_walls import PULLED_WALL_COLUMNS, PulledWall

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
DEPTH_COLUMNS = [
    "event_time", "received_at", "exchange", "symbol",
    "bid_prices", "bid_quantities", "ask_prices", "ask_quantities",
]
LIQUIDATION_COLUMNS = ["event_time", "received_at", "exchange", "symbol", "side", "price", "avg_price", "quantity", "status", "raw_payload"]
MARK_COLUMNS = ["event_time", "exchange", "symbol", "mark_price", "index_price", "funding_rate", "next_funding_time"]
OPEN_INTEREST_COLUMNS = ["event_time", "exchange", "symbol", "open_interest", "source"]
FUNDING_COLUMNS = ["event_time", "exchange", "symbol", "funding_rate", "mark_price"]
DEPTH_QUEUE_SIZE = 600
# Kept for callers that predate order book storage.
COLUMNS = TRADE_COLUMNS
BATCH_SIZE = 5_000
# After the first row of a batch arrives, wait this long for more before inserting. Inserting on
# every arrival made ~7 tiny inserts a second (about 20 trades each); every insert is a new part
# in the table and in each rollup it feeds, and ClickHouse spent cores merging them. Live data is
# published to Redis before storage, so this delays only what queries read back.
FLUSH_SECONDS = 1.0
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
    # None: created on the first insert (by client_factory), so processes that never record do
    # not open a client for this table.
    client: object | None
    inserted: int = 0
    insert_failures: int = 0
    unpersisted_on_shutdown: int = 0
    last_insert_at: datetime | None = None
    last_insert_error: str | None = None
    flush_seconds: float = FLUSH_SECONDS
    client_factory: Callable[[], object] | None = field(default=None, repr=False)
    task: asyncio.Task | None = field(default=None, repr=False)
    # Reused for every insert: without it the client asks ClickHouse to DESCRIBE the table first,
    # one extra query per insert.
    context: object | None = field(default=None, repr=False)

    def insert_rows(self, batch: list[list]) -> None:
        if self.client is None and self.client_factory is not None:
            self.client = self.client_factory()
        if self.context is None and hasattr(self.client, "create_insert_context"):
            self.context = self.client.create_insert_context(table=self.table, column_names=self.columns)
        if self.context is None:
            self.client.insert(self.table, batch, column_names=self.columns)
            return
        try:
            self.context.data = batch
            self.client.data_insert(self.context)
        except Exception:
            # Start from a fresh context after any failure (it may still hold the failed batch).
            self.context = None
            raise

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
    # No session: a session refuses concurrent queries, and each market's feed reads its resume
    # point through the shared client at the same moment on startup. Nothing here needs session state.
    return clickhouse_connect.get_client(
        host=settings.clickhouse_host, port=settings.clickhouse_port,
        username=settings.clickhouse_user, password=settings.clickhouse_password,
        database=settings.clickhouse_database, autogenerate_session_id=False,
    )


class Storage:
    def __init__(self):
        # Schema migrations and each feed's resume point; each table writer has its own client.
        self.ch = new_clickhouse_client()
        self.redis = Redis.from_url(settings.redis_url, decode_responses=True)
        self.trades = TableWriter("trades", TRADE_COLUMNS, asyncio.Queue(maxsize=QUEUE_SIZE), new_clickhouse_client())
        self.books = TableWriter(
            "orderbook_snapshots", BOOK_COLUMNS, asyncio.Queue(maxsize=BOOK_QUEUE_SIZE), new_clickhouse_client()
        )
        self.depth = TableWriter("orderbook_depth", DEPTH_COLUMNS, asyncio.Queue(maxsize=DEPTH_QUEUE_SIZE), new_clickhouse_client())
        # Derivatives data (providers/binance_derivatives.py). Less urgent than trades, so batched
        # longer: fewer, larger inserts. Liquidations are never dropped; mark prices (superseded a
        # second later) are dropped and counted when the queue is full.
        self.liquidations = TableWriter("liquidations", LIQUIDATION_COLUMNS, asyncio.Queue(maxsize=20_000), None, flush_seconds=2.0, client_factory=new_clickhouse_client)
        self.marks = TableWriter("mark_prices", MARK_COLUMNS, asyncio.Queue(maxsize=3_600), None, flush_seconds=5.0, client_factory=new_clickhouse_client)
        self.open_interest = TableWriter("open_interest", OPEN_INTEREST_COLUMNS, asyncio.Queue(maxsize=50_000), None, flush_seconds=10.0, client_factory=new_clickhouse_client)
        self.funding = TableWriter("funding_settlements", FUNDING_COLUMNS, asyncio.Queue(maxsize=10_000), None, flush_seconds=5.0, client_factory=new_clickhouse_client)
        # Pulled walls (providers/pulled_walls.py): a few an hour.
        self.pulled_walls = TableWriter("pulled_walls", PULLED_WALL_COLUMNS, asyncio.Queue(maxsize=10_000), None, flush_seconds=5.0, client_factory=new_clickhouse_client)
        # Iceberg candidates (providers/icebergs.py): stored for calibration, not published live yet.
        self.iceberg_candidates = TableWriter("iceberg_candidates", ICEBERG_COLUMNS, asyncio.Queue(maxsize=20_000), None, flush_seconds=5.0, client_factory=new_clickhouse_client)
        self.marks_dropped = 0
        self.depth_dropped = 0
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

    # Order book tables and the time column their TTL applies to: raw snapshots, then rollups.
    RAW_BOOK_TABLES = {"orderbook_snapshots": "event_time", "orderbook_depth": "event_time"}
    BOOK_ROLLUP_TABLES = {
        "orderbook_levels_10s": "bucket", "orderbook_snapshots_10s": "bucket",
        "orderbook_depth_levels_10s": "bucket", "orderbook_depth_snapshots_10s": "bucket",
    }

    def apply_retention(self) -> None:
        """Set (or remove) the order book TTLs from ORDERBOOK_RETENTION_DAYS (raw snapshots) and
        ORDERBOOK_ROLLUP_RETENTION_DAYS (10 s rollups). ClickHouse drops expired rows during
        merges; trades are never given a TTL."""
        for tables, days in ((self.RAW_BOOK_TABLES, settings.orderbook_retention_days), (self.BOOK_ROLLUP_TABLES, settings.orderbook_rollup_retention_days)):
            for table, column in tables.items():
                if days > 0:
                    self.ch.command(f"ALTER TABLE {table} MODIFY TTL toDateTime({column}) + INTERVAL {int(days)} DAY")
                else:
                    try:
                        self.ch.command(f"ALTER TABLE {table} REMOVE TTL")
                    except Exception:
                        pass  # no TTL set
        describe = lambda days: f"{days} days" if days > 0 else "keep everything"
        logger.info(
            "Order book retention: raw snapshots %s, 10 s rollups %s",
            describe(settings.orderbook_retention_days), describe(settings.orderbook_rollup_retention_days),
        )

    def backfill_trade_rollups(self) -> None:
        """Fill footprint_1m / bars_1m from all stored trades once, then verify them.

        Runs at startup before any writer or feed starts (and must not overlap an archive
        import), so no trade can reach the rollups through the materialized views while
        history is copied. Interrupted or unverified runs are redone from scratch: the
        derived tables are cleared first, raw trades are never touched. Until the state row
        exists, every query reads raw trades.
        """
        if int(self.ch.command("SELECT count() FROM rollup_state FINAL WHERE name = 'trades_1m'")):
            return
        logger.info("Backfilling per-minute trade rollups from stored trades")
        self.ch.command("TRUNCATE TABLE footprint_1m")
        self.ch.command("TRUNCATE TABLE bars_1m")
        self.ch.command(
            """
            INSERT INTO footprint_1m
            SELECT toStartOfMinute(event_time) AS minute, exchange, symbol, price,
                   toDecimal128(sumIf(quantity, aggressor_side = 'SELL'), 8), toDecimal128(sumIf(quantity, aggressor_side = 'BUY'), 8),
                   countIf(aggressor_side = 'SELL'), countIf(aggressor_side = 'BUY')
            FROM trades GROUP BY minute, exchange, symbol, price
            """
        )
        self.ch.command(
            """
            INSERT INTO bars_1m
            SELECT toStartOfMinute(event_time) AS minute, exchange, symbol,
                   argMinState(price, (event_time, agg_trade_id)), max(price), min(price),
                   argMaxState(price, (event_time, agg_trade_id)), count()
            FROM trades GROUP BY minute, exchange, symbol
            """
        )
        raw = self.ch.query("SELECT count(), sum(quantity), sumIf(quantity, aggressor_side = 'BUY') FROM trades").result_rows[0]
        footprint = self.ch.query("SELECT sum(bid_trades + ask_trades), sum(bid_qty + ask_qty), sum(ask_qty) FROM footprint_1m").result_rows[0]
        bars = self.ch.query("SELECT sum(trades) FROM bars_1m").result_rows[0][0]
        if not (int(raw[0]) == int(footprint[0]) == int(bars) and raw[1] == footprint[1] and raw[2] == footprint[2]):
            logger.error("Trade rollup check failed (raw %s, footprint %s, bars %s); queries keep using raw trades", raw, footprint, bars)
            return
        self.ch.insert(
            "rollup_state", [["trades_1m", datetime.now(timezone.utc), f"{raw[0]} trades, {raw[1]} BTC"]],
            column_names=["name", "completed_at", "detail"],
        )
        logger.info("Trade rollups complete and verified: %s trades", raw[0])

    async def start(self):
        await asyncio.to_thread(self.apply_migrations)
        if settings.ingest_enabled:
            await asyncio.to_thread(self.apply_retention)
        await asyncio.to_thread(self.backfill_rollups)
        if settings.ingest_enabled:
            await asyncio.to_thread(self.backfill_trade_rollups)
        self.running = True
        for writer in self.writers:
            writer.task = asyncio.create_task(self._writer(writer))

    @property
    def writers(self) -> tuple[TableWriter, ...]:
        return (self.trades, self.books, self.depth, self.liquidations, self.marks, self.open_interest, self.funding, self.pulled_walls, self.iceberg_candidates)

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

    async def save_liquidation(self, liquidation: Liquidation) -> None:
        """Queue a liquidation for ClickHouse and publish it on liq:<exchange>:<symbol>."""
        await self.liquidations.queue.put([
            liquidation.event_time, liquidation.received_at, liquidation.exchange, liquidation.symbol, liquidation.side,
            liquidation.price, liquidation.avg_price, liquidation.quantity, liquidation.status, liquidation.raw_payload,
        ])
        await self._publish(f"liq:{liquidation.exchange}:{liquidation.symbol}", orjson.dumps(liquidation.wire()).decode())

    async def save_pulled_wall(self, exchange: str, symbol: str, event: PulledWall) -> None:
        """Queue a pulled wall for ClickHouse and publish it on pull:<exchange>:<symbol>."""
        await self.pulled_walls.queue.put(event.row(exchange, symbol))
        await self._publish(f"pull:{exchange}:{symbol}", orjson.dumps(event.wire(exchange, symbol)).decode())

    async def save_iceberg_candidate(self, exchange: str, symbol: str, candidate: IcebergCandidate) -> None:
        await self.iceberg_candidates.queue.put(candidate.row(exchange, symbol))

    async def save_mark(self, mark: MarkPrice, live: dict[str, object]) -> None:
        """Queue a mark price row; `live` (mark, index, funding and the latest open interest) goes
        to deriv:<exchange>:<symbol>, where clients only need the newest."""
        try:
            self.marks.queue.put_nowait([mark.event_time, mark.exchange, mark.symbol, mark.mark_price, mark.index_price, mark.funding_rate, mark.next_funding_time])
        except asyncio.QueueFull:
            self.marks_dropped += 1
        await self._publish(f"deriv:{mark.exchange}:{mark.symbol}", orjson.dumps(live).decode())

    async def save_open_interest(self, exchange: str, symbol: str, rows: list[tuple[datetime, Decimal]], source: str) -> None:
        for event_time, value in rows:
            await self.open_interest.queue.put([event_time, exchange, symbol, value, source])

    async def save_funding(self, exchange: str, symbol: str, rows: list[tuple[datetime, Decimal, Decimal]]) -> None:
        for event_time, rate, mark_price in rows:
            await self.funding.queue.put([event_time, exchange, symbol, rate, mark_price])

    def trades_mark(self) -> int:
        """How many trades have been queued so far. Rows are stored in queue order (a failed
        batch is retried, never skipped), so once `trades.inserted` reaches this mark every trade
        queued before it is in ClickHouse."""
        return self.queued

    async def wait_trades_stored(self, mark: int, timeout: float = 60.0) -> bool:
        """Waits until the trades queued up to `mark` are stored; False if it took longer than timeout."""
        deadline = asyncio.get_running_loop().time() + timeout
        while self.trades.inserted < mark:
            if asyncio.get_running_loop().time() > deadline:
                return False
            await asyncio.sleep(0.2)
        return True

    async def publish_data_changed(self, exchange: str, symbol: str, start: datetime, end: datetime, reason: str) -> None:
        """Tells live clients that stored history between start and end changed (for example a
        backfill), so a chart showing that span reloads it instead of reloading everything on a timer."""
        message = {"type": "data_changed", "exchange": exchange, "symbol": symbol, "start": start.isoformat(), "end": end.isoformat(), "reason": reason}
        await self._publish(f"data:{exchange}:{symbol}", orjson.dumps(message).decode())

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

    async def save_depth(self, row: list) -> None:
        """Queue a full-depth book in $1 rows (DEPTH_COLUMNS); superseded seconds later, so
        it is dropped and counted rather than stalling the feed under backpressure."""
        try:
            self.depth.queue.put_nowait(row)
        except asyncio.QueueFull:
            self.depth_dropped += 1

    async def publish_book_rows(self, exchange: str, symbol: str, row_size, payload: dict) -> None:
        """Live book grouped at one display row size, on book:<exchange>:<symbol>:<row size>."""
        await self._publish(f"book:{exchange}:{symbol}:{format(row_size.normalize(), 'f')}", orjson.dumps(payload).decode())

    async def _insert_with_retry(self, writer: TableWriter, batch: list[list]) -> bool:
        attempt = 0
        while True:
            try:
                await asyncio.to_thread(writer.insert_rows, batch)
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
            # Let the batch fill (not while shutting down: then everything goes out at once).
            if self.running and writer.flush_seconds > 0:
                await asyncio.sleep(writer.flush_seconds)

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
            "depth": {**self.depth.status(), "dropped": self.depth_dropped},
            "liquidations": self.liquidations.status(),
            "mark_prices": {**self.marks.status(), "dropped": self.marks_dropped},
            "open_interest": self.open_interest.status(),
            "funding": self.funding.status(),
            "pulled_walls": self.pulled_walls.status(),
            "iceberg_candidates": self.iceberg_candidates.status(),
        }

    async def close(self):
        self.running = False
        for writer in self.writers:
            if writer.task:
                await writer.task
        await self.redis.aclose()
        for clickhouse in (self.ch, *(writer.client for writer in self.writers if writer.client is not None)):
            await asyncio.to_thread(clickhouse.close)
