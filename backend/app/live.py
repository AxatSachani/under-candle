"""Live fan-out and request sharing for the market API.

LiveHub: one Redis subscription per process, shared by every market WebSocket it serves, opened
when the first socket connects (a process that serves none never subscribes). Each socket gets
its messages in batches (one frame per BATCH_SECONDS) instead of one frame per trade, and order
book channels are conflated (only the newest snapshot in a batch is sent; each one replaces the
last anyway). Before this, every socket opened its own Redis connection and polled it every 20 ms.

Sharing identical live HTTP requests between users is in sharing.py.
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

import orjson
from redis.asyncio import Redis

from .metrics import METRICS

logger = logging.getLogger("orderflow.live")

BATCH_SECONDS = 0.1
# A socket that cannot keep up (no read for minutes) is closed; the client reconnects and reseeds.
MAX_PENDING = 20_000
# data:<exchange>:<symbol> announces stored history that changed (a backfill), so charts reload it;
# liq: carries liquidations, deriv: the newest mark price, funding and open interest, pull: pulled walls.
PATTERNS = ("trades:*", "book:*", "alerts:*", "data:*", "liq:*", "deriv:*", "pull:*")
# Channels where only the newest message matters: a batch keeps just that one.
CONFLATED = ("book:", "deriv:")
# Trade fields the terminal uses; the rest of the stored trade stays out of every frame.
TRADE_FIELDS = ("type", "id", "event_time", "price", "quantity", "aggressor_side")


def compact_trade(data: str) -> str:
    trade = orjson.loads(data)
    return orjson.dumps({key: trade[key] for key in TRADE_FIELDS if key in trade}).decode()


class Subscriber:
    """Pending messages for one socket."""

    def __init__(self, channels: list[str]):
        self.channels = channels
        self.items: list[str] = []
        self.latest: dict[str, str] = {}  # book channels: newest snapshot only
        self.wake = asyncio.Event()
        self.overflow = False

    def push(self, channel: str, data: str) -> None:
        if channel.startswith(CONFLATED):
            self.latest[channel] = data
        else:
            self.items.append(data)
            if len(self.items) > MAX_PENDING:
                self.overflow = True
        self.wake.set()

    def take(self) -> list[str]:
        items = self.items
        items.extend(self.latest.values())
        self.items, self.latest = [], {}
        return items


def batch_frame(items: list[str]) -> str:
    """Items are already JSON; joining them avoids parsing and re-encoding per socket."""
    return '{"type":"batch","items":[' + ",".join(items) + "]}"


class LiveHub:
    def __init__(self, redis_url: str):
        self.redis_url = redis_url
        self.subscribers: dict[str, set[Subscriber]] = {}
        self.task: asyncio.Task[None] | None = None
        self.started = False
        self.received = 0
        self.delivered = 0

    async def start(self) -> None:
        """Ready to serve; the Redis subscription itself opens with the first socket."""
        self.started = True

    async def stop(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    def add(self, subscriber: Subscriber) -> None:
        if self.task is None and self.started:
            self.task = asyncio.create_task(self._run())
        for channel in subscriber.channels:
            self.subscribers.setdefault(channel, set()).add(subscriber)

    def remove(self, subscriber: Subscriber) -> None:
        for channel in subscriber.channels:
            members = self.subscribers.get(channel)
            if members is not None:
                members.discard(subscriber)
                if not members:
                    del self.subscribers[channel]

    def dispatch(self, channel: str, data: str) -> None:
        self.received += 1
        members = self.subscribers.get(channel)
        if not members:
            return
        if channel.startswith("trades:"):
            data = compact_trade(data)
        for subscriber in members:
            subscriber.push(channel, data)
        self.delivered += len(members)

    async def _run(self) -> None:
        delay = 1.0
        while True:
            redis = Redis.from_url(self.redis_url, decode_responses=True)
            pubsub = redis.pubsub()
            try:
                await pubsub.psubscribe(*PATTERNS)
                delay = 1.0
                async for message in pubsub.listen():
                    if message.get("type") == "pmessage" and message.get("data"):
                        try:
                            self.dispatch(message["channel"], message["data"])
                        except Exception:
                            logger.exception("Live message on %s could not be delivered", message.get("channel"))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Live subscription lost (%s); reconnecting in %.0f s", exc, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30.0)
            finally:
                await pubsub.aclose()
                await redis.aclose()

    async def pump(self, subscriber: Subscriber, send: Callable[[str], Awaitable[None]]) -> None:
        """Send the subscriber's messages, one batch per BATCH_SECONDS while there is traffic."""
        while True:
            await subscriber.wake.wait()
            await asyncio.sleep(BATCH_SECONDS)
            subscriber.wake.clear()
            if subscriber.overflow:
                raise OverflowError("live socket fell too far behind")
            items = subscriber.take()
            if items:
                await send(batch_frame(items))
