import asyncio
import logging
from datetime import datetime, timezone

import orjson
import clickhouse_connect
from redis.asyncio import Redis
from .config import settings
from .models import Trade

logger = logging.getLogger("orderflow.storage")

COLUMNS = [
    "event_time", "received_at", "exchange", "symbol", "price",
    "quantity", "quote_quantity", "aggressor_side",
    "buyer_is_maker", "raw_payload"
]
BATCH_SIZE = 500
QUEUE_SIZE = 50_000
MAX_RETRY_DELAY = 30
# Once shutdown has begun, give a failing ClickHouse this many attempts before
# reporting the batch as unpersisted (instead of blocking shutdown forever).
SHUTDOWN_INSERT_ATTEMPTS = 5


class Storage:
    def __init__(self):
        self.ch = clickhouse_connect.get_client(
            host=settings.clickhouse_host, port=settings.clickhouse_port,
            username=settings.clickhouse_user, password=settings.clickhouse_password,
            database=settings.clickhouse_database,
        )
        self.redis = Redis.from_url(settings.redis_url, decode_responses=True)
        self.queue: asyncio.Queue[list] = asyncio.Queue(maxsize=QUEUE_SIZE)
        self.worker = None
        self.running = False
        self.queued = 0
        self.inserted = 0
        self.insert_failures = 0
        self.publish_failures = 0
        self.unpersisted_on_shutdown = 0
        self.last_insert_at: datetime | None = None
        self.last_insert_error: str | None = None
        self.last_publish_error: str | None = None

    async def start(self):
        self.running = True
        self.worker = asyncio.create_task(self._writer())

    async def save_trade(self, trade: Trade):
        row = [
            trade.event_time, trade.received_at, trade.exchange, trade.symbol,
            trade.price, trade.quantity, trade.quote_quantity,
            trade.aggressor_side, int(trade.buyer_is_maker), trade.raw_payload
        ]
        # Bounded queue applies backpressure instead of silently dropping ticks.
        await self.queue.put(row)
        self.queued += 1
        # Live fanout is best effort: the trade is already queued for ClickHouse, so a
        # Redis outage only affects live subscribers and must not stop ingestion.
        try:
            await self.redis.publish(
                f"trades:{trade.exchange}:{trade.symbol}",
                orjson.dumps(trade.wire()).decode()
            )
        except Exception as exc:
            self.publish_failures += 1
            self.last_publish_error = str(exc)
            if self.publish_failures == 1 or self.publish_failures % 1000 == 0:
                logger.warning("Redis publish failed (%d failures so far): %s", self.publish_failures, exc)

    async def _insert_with_retry(self, batch: list[list]) -> bool:
        attempt = 0
        while True:
            try:
                await asyncio.to_thread(self.ch.insert, "trades", batch, column_names=COLUMNS)
                self.inserted += len(batch)
                self.last_insert_at = datetime.now(timezone.utc)
                if self.last_insert_error:
                    logger.info("ClickHouse insert recovered after %d failed attempt(s)", attempt)
                    self.last_insert_error = None
                return True
            except Exception as exc:
                attempt += 1
                self.insert_failures += 1
                self.last_insert_error = str(exc)
                logger.exception("ClickHouse insert of %d trades failed (attempt %d)", len(batch), attempt)
                if not self.running and attempt >= SHUTDOWN_INSERT_ATTEMPTS:
                    return False
                await asyncio.sleep(min(2 * attempt, MAX_RETRY_DELAY))

    async def _writer(self):
        while self.running or not self.queue.empty():
            batch = []
            try:
                first = await asyncio.wait_for(self.queue.get(), timeout=1.0)
                batch.append(first)
            except asyncio.TimeoutError:
                continue

            while len(batch) < BATCH_SIZE:
                try:
                    batch.append(self.queue.get_nowait())
                except asyncio.QueueEmpty:
                    break

            # Retry the same batch; never mark it complete on a failed insert.
            if not await self._insert_with_retry(batch):
                remaining = len(batch) + self.queue.qsize()
                self.unpersisted_on_shutdown += remaining
                logger.error(
                    "Shutting down with %d trades NOT persisted to ClickHouse: %s",
                    remaining, self.last_insert_error,
                )
                return
            for _ in batch:
                self.queue.task_done()

    def status(self) -> dict[str, object]:
        return {
            "queue_depth": self.queue.qsize(),
            "queue_capacity": QUEUE_SIZE,
            "queued": self.queued,
            "inserted": self.inserted,
            "insert_failures": self.insert_failures,
            "publish_failures": self.publish_failures,
            "unpersisted_on_shutdown": self.unpersisted_on_shutdown,
            "last_insert_at": self.last_insert_at.isoformat() if self.last_insert_at else None,
            "last_insert_error": self.last_insert_error,
            "last_publish_error": self.last_publish_error,
        }

    async def close(self):
        self.running = False
        if self.worker:
            await self.worker
        await self.redis.aclose()
        await asyncio.to_thread(self.ch.close)
