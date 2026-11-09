"""Live fan-out and request sharing for the market API.

LiveHub: one Redis subscription per API process, shared by every market WebSocket. Each socket
gets its messages in batches (one frame per BATCH_SECONDS) instead of one frame per trade, and
order book channels are conflated (only the newest snapshot in a batch is sent; each one
replaces the last anyway). Before this, every socket opened its own Redis connection and polled
it every 20 ms.

shared_when_live: identical live requests (no start/end) running at the same moment share one
computation, and its result is reused for SHARED_TTL seconds. Every open terminal asks for the
same bars when a bar closes, so database work stays flat as users are added.
"""
from __future__ import annotations

import asyncio
import functools
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any, TypeVar

import orjson
from redis.asyncio import Redis

from .metrics import METRICS

logger = logging.getLogger("orderflow.live")

BATCH_SECONDS = 0.1
# A socket that cannot keep up (no read for minutes) is closed; the client reconnects and reseeds.
MAX_PENDING = 20_000
PATTERNS = ("trades:*", "book:*", "alerts:*")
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
        if channel.startswith("book:"):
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
        self.received = 0
        self.delivered = 0

    async def start(self) -> None:
        self.task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    def add(self, subscriber: Subscriber) -> None:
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


# ---- request sharing ------------------------------------------------------------------------

SHARED_TTL = 1.0
T = TypeVar("T")
_shared: dict[tuple, tuple[asyncio.Task, list[float]]] = {}


def _forget_expired(now: float) -> None:
    for key in [key for key, (task, done_at) in _shared.items() if task.done() and done_at and now - done_at[0] > SHARED_TTL]:
        del _shared[key]


async def shared_result(key: tuple, factory: Callable[[], Awaitable[T]]) -> T:
    now = time.monotonic()
    entry = _shared.get(key)
    if entry is not None:
        task, done_at = entry
        fresh = not task.done() or (done_at and now - done_at[0] <= SHARED_TTL and not task.cancelled() and task.exception() is None)
        if fresh:
            METRICS.shared_hits += 1
            return await asyncio.shield(task)
    METRICS.shared_misses += 1
    _forget_expired(now)
    task = asyncio.ensure_future(factory())
    done_at: list[float] = []

    def finished(done: asyncio.Task) -> None:
        done_at.append(time.monotonic())
        # A failure is never reused: the next request computes again.
        if done.cancelled() or done.exception() is not None:
            if _shared.get(key, (None,))[0] is done:
                del _shared[key]

    task.add_done_callback(finished)
    _shared[key] = (task, done_at)
    return await asyncio.shield(task)


def shared_when_live(endpoint: Callable[..., Awaitable[Any]]) -> Callable[..., Awaitable[Any]]:
    """Share live (no start/end) calls of a market-data endpoint between users. The endpoint's
    parameters must all be hashable and its result must not depend on the caller."""

    @functools.wraps(endpoint)
    async def wrapper(**kwargs: Any) -> Any:
        if kwargs.get("start") is not None or kwargs.get("end") is not None:
            return await endpoint(**kwargs)
        key = (endpoint.__name__, tuple(sorted(kwargs.items())))
        return await shared_result(key, lambda: endpoint(**kwargs))

    return wrapper
