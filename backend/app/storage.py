import asyncio
import orjson
import clickhouse_connect
from redis.asyncio import Redis
from .config import settings
from .models import Trade

COLUMNS = [
    "event_time", "received_at", "exchange", "symbol", "price",
    "quantity", "quote_quantity", "aggressor_side",
    "buyer_is_maker", "raw_payload"
]

class Storage:
    def __init__(self):
        self.ch = clickhouse_connect.get_client(
            host=settings.clickhouse_host, port=settings.clickhouse_port,
            username=settings.clickhouse_user, password=settings.clickhouse_password,
            database=settings.clickhouse_database,
        )
        self.redis = Redis.from_url(settings.redis_url, decode_responses=True)
        self.queue = asyncio.Queue(maxsize=50000)
        self.worker = None
        self.running = False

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
        await self.redis.publish(
            f"trades:{trade.exchange}:{trade.symbol}",
            orjson.dumps(trade.wire()).decode()
        )

    async def _writer(self):
        while self.running or not self.queue.empty():
            batch = []
            try:
                first = await asyncio.wait_for(self.queue.get(), timeout=1.0)
                batch.append(first)
            except asyncio.TimeoutError:
                continue

            while len(batch) < 500:
                try:
                    batch.append(self.queue.get_nowait())
                except asyncio.QueueEmpty:
                    break

            # Retry the same batch; do not mark it complete on a failed insert.
            while True:
                try:
                    await asyncio.to_thread(
                        self.ch.insert, "trades", batch, column_names=COLUMNS
                    )
                    for _ in batch:
                        self.queue.task_done()
                    break
                except Exception:
                    await asyncio.sleep(2)

    async def close(self):
        self.running = False
        if self.worker:
            await self.worker
        await self.redis.aclose()
        await asyncio.to_thread(self.ch.close)
