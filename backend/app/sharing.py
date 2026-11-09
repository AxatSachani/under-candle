"""Live results computed once for every API process.

Many users watch the same few views (market, interval, row size, window), and a live view's
answer only changes as trades arrive. A request to a shared endpoint without a time range is
answered from the newest result for its exact parameters if that result is at most SHARED_TTL old;
otherwise one caller computes it and the others wait for that result:

- within a process, concurrent identical requests share one task;
- across processes and containers, Redis holds the encoded result (`live:v:<key>`, expiring after
  SHARED_TTL) and a lock (`live:l:<key>`): the process that takes the lock computes, the others
  poll for the value. A lock holder that dies stops blocking others when the lock expires.

Results are stored already JSON-encoded, so every process sends the same bytes without encoding
them again. If Redis is unavailable, each process computes for itself (correct, only less shared).
A failed computation is never stored: the next request computes again.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import secrets
import time
from collections.abc import Awaitable, Callable
from typing import Any

from redis.exceptions import RedisError

from .metrics import METRICS

logger = logging.getLogger("orderflow.sharing")

SHARED_TTL = 1.0
# Longer than the slowest live computation; a holder that dies blocks others at most this long.
LOCK_SECONDS = 20.0
POLL_SECONDS = 0.025
# Part of every key: a different build never serves another build's encoding.
FORMAT = 1
_RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"


def live_shared(endpoint: Callable[..., Awaitable[Any]]) -> Callable[..., Awaitable[Any]]:
    """Marks a market-data endpoint whose live calls (no start/end) may be shared between users.
    Its parameters must fully determine its result. The sharing itself happens at the HTTP layer
    (encoding.EncodedJSONRoute), so calling the function directly always computes."""
    endpoint.__live_shared__ = True  # type: ignore[attr-defined]
    return endpoint


def result_key(name: str, parameters: dict[str, Any]) -> str:
    text = repr((FORMAT, name, sorted(parameters.items())))
    return hashlib.sha256(text.encode()).hexdigest()[:32]


class LiveResults:
    def __init__(self) -> None:
        self.redis: Any = None
        self._local: dict[str, tuple[asyncio.Task, list[float]]] = {}
        self._redis_errors = 0

    def attach(self, redis: Any) -> None:
        """A Redis client that returns bytes (decode_responses=False); None disables sharing across processes."""
        self.redis = redis

    def clear(self) -> None:
        self._local.clear()

    async def get(self, key: str, compute: Callable[[], Awaitable[bytes]]) -> bytes:
        now = time.monotonic()
        entry = self._local.get(key)
        if entry is not None:
            task, done_at = entry
            fresh = not task.done() or (done_at and now - done_at[0] <= SHARED_TTL and not task.cancelled() and task.exception() is None)
            if fresh:
                METRICS.shared_hits += 1
                return await asyncio.shield(task)
        for stale in [item for item, (task, done_at) in self._local.items() if task.done() and done_at and now - done_at[0] > SHARED_TTL]:
            del self._local[stale]
        METRICS.shared_misses += 1
        task = asyncio.ensure_future(self._distributed(key, compute))
        done_at: list[float] = []

        def finished(done: asyncio.Task) -> None:
            done_at.append(time.monotonic())
            if (done.cancelled() or done.exception() is not None) and self._local.get(key, (None,))[0] is done:
                del self._local[key]

        task.add_done_callback(finished)
        self._local[key] = (task, done_at)
        return await asyncio.shield(task)

    async def _redis(self, operation: Awaitable[Any]) -> tuple[bool, Any]:
        """(succeeded, result) of one Redis call; failures are counted and logged, never raised."""
        try:
            return True, await operation
        except (RedisError, OSError) as exc:
            self._redis_errors += 1
            if self._redis_errors == 1 or self._redis_errors % 100 == 0:
                logger.warning("Shared live results unavailable (%d errors so far): %s", self._redis_errors, exc)
            return False, None

    async def _distributed(self, key: str, compute: Callable[[], Awaitable[bytes]]) -> bytes:
        redis = self.redis
        if redis is None:
            return await compute()
        value_key, lock_key = f"live:v:{key}", f"live:l:{key}"
        token = secrets.token_hex(8)
        deadline = time.monotonic() + LOCK_SECONDS
        while True:
            ok, cached = await self._redis(redis.get(value_key))
            if not ok:
                return await compute()
            if cached is not None:
                METRICS.shared_remote_hits += 1
                return cached
            ok, locked = await self._redis(redis.set(lock_key, token, nx=True, px=int(LOCK_SECONDS * 1000)))
            if not ok:
                return await compute()
            if locked:
                try:
                    body = await compute()
                except BaseException:
                    # A failure is never stored; release the lock so the next caller computes.
                    await self._redis(redis.eval(_RELEASE, 1, lock_key, token))
                    raise
                # The value first, then the lock: a waiter that sees the lock gone finds the value.
                # Only our own lock is released (it may have expired and been taken since).
                await self._redis(redis.set(value_key, body, px=int(SHARED_TTL * 1000)))
                await self._redis(redis.eval(_RELEASE, 1, lock_key, token))
                return body
            if time.monotonic() > deadline:
                # The holder is gone or far too slow: answer this request ourselves.
                return await compute()
            await asyncio.sleep(POLL_SECONDS)


RESULTS = LiveResults()
