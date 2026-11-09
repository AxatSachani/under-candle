import asyncio
import time
from decimal import Decimal

import orjson
import pytest
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisConnectionError

from app import sharing
from app.encoding import EncodedJSONRoute
from app.sharing import LiveResults, live_shared, result_key


class FakeRedis:
    """The few Redis commands the shared results use, with expiry, for several 'processes'."""

    def __init__(self) -> None:
        self.data: dict[str, tuple[object, float]] = {}
        self.down = False

    def _check(self) -> None:
        if self.down:
            raise RedisConnectionError("redis down")

    def _live(self, key: str):
        value, expires = self.data.get(key, (None, 0.0))
        if value is not None and time.monotonic() >= expires:
            del self.data[key]
            return None
        return value

    async def get(self, key):
        self._check()
        return self._live(key)

    async def set(self, key, value, nx=False, px=None):
        self._check()
        if nx and self._live(key) is not None:
            return None
        self.data[key] = (value, time.monotonic() + (px or 10**9) / 1000)
        return True

    async def eval(self, script, numkeys, key, token):
        self._check()
        if self._live(key) == token:
            del self.data[key]
            return 1
        return 0


def counting_compute(calls: list, value: bytes = b'{"bars":[]}', delay: float = 0.05):
    async def compute() -> bytes:
        calls.append(1)
        await asyncio.sleep(delay)
        return value

    return compute


def test_many_processes_compute_a_live_view_once_and_reuse_it_for_the_ttl() -> None:
    async def run() -> None:
        redis = FakeRedis()
        processes = [LiveResults() for _ in range(4)]
        for process in processes:
            process.attach(redis)
        calls: list = []
        compute = counting_compute(calls)
        # 4 processes × 5 concurrent identical requests: one computation in total.
        results = await asyncio.gather(*(process.get("k", compute) for process in processes for _ in range(5)))
        assert len(calls) == 1 and set(results) == {b'{"bars":[]}'}
        # Within the TTL a new request (any process) is answered without computing.
        fresh = LiveResults()
        fresh.attach(redis)
        assert await fresh.get("k", compute) == b'{"bars":[]}' and len(calls) == 1
        # After the TTL the next request computes again.
        await asyncio.sleep(sharing.SHARED_TTL + 0.05)
        other = LiveResults()
        other.attach(redis)
        await other.get("k", compute)
        assert len(calls) == 2

    asyncio.run(run())


def test_a_failed_computation_is_never_stored_and_releases_the_lock() -> None:
    async def run() -> None:
        redis = FakeRedis()
        process = LiveResults()
        process.attach(redis)

        async def fail() -> bytes:
            raise RuntimeError("database down")

        with pytest.raises(RuntimeError):
            await process.get("k", fail)
        assert redis.data == {}  # neither a value nor a lock left behind
        calls: list = []
        assert await process.get("k", counting_compute(calls, b"ok", 0)) == b"ok" and len(calls) == 1

    asyncio.run(run())


def test_without_redis_each_process_still_answers_correctly() -> None:
    async def run() -> None:
        redis = FakeRedis()
        redis.down = True
        processes = [LiveResults() for _ in range(2)]
        for process in processes:
            process.attach(redis)
        calls: list = []
        compute = counting_compute(calls)
        results = await asyncio.gather(*(process.get("k", compute) for process in processes for _ in range(3)))
        # Shared within each process only: one computation per process, every answer correct.
        assert len(calls) == 2 and set(results) == {b'{"bars":[]}'}

    asyncio.run(run())


def test_a_waiter_computes_itself_when_the_lock_holder_is_gone(monkeypatch) -> None:
    async def run() -> None:
        monkeypatch.setattr(sharing, "LOCK_SECONDS", 0.2)
        redis = FakeRedis()
        # Another process took the lock and died (its lock expires after LOCK_SECONDS).
        await redis.set("live:l:k", "dead-process", nx=True, px=200)
        process = LiveResults()
        process.attach(redis)
        calls: list = []
        started = time.monotonic()
        assert await process.get("k", counting_compute(calls, b"ok", 0)) == b"ok"
        assert len(calls) == 1 and time.monotonic() - started < 1.0

    asyncio.run(run())


def test_keys_follow_every_parameter() -> None:
    assert result_key("footprint", {"symbol": "BTCUSDT", "candles": 100}) == result_key("footprint", {"candles": 100, "symbol": "BTCUSDT"})
    assert result_key("footprint", {"symbol": "BTCUSDT", "candles": 100}) != result_key("footprint", {"symbol": "ETHUSDT", "candles": 100})
    assert result_key("footprint", {"rows": Decimal("10")}) != result_key("signals", {"rows": Decimal("10")})


def test_http_shares_live_calls_and_never_ranged_ones(monkeypatch) -> None:
    redis = FakeRedis()
    results = LiveResults()
    results.attach(redis)
    monkeypatch.setattr("app.encoding.RESULTS", results)
    calls = []
    router = APIRouter(route_class=EncodedJSONRoute)

    @router.get("/bars")
    @live_shared
    async def bars(symbol: str = "BTCUSDT", start: str | None = None, end: str | None = None) -> dict:
        calls.append((symbol, start))
        return {"symbol": symbol, "price": Decimal("74440.3"), "call": len(calls)}

    app = FastAPI()
    app.include_router(router)
    http = TestClient(app)
    first = http.get("/bars").json()
    assert http.get("/bars").json() == first == {"symbol": "BTCUSDT", "price": 74440.3, "call": 1}
    assert http.get("/bars", params={"symbol": "ETHUSDT"}).json()["call"] == 2  # other parameters, own result
    http.get("/bars", params={"start": "a", "end": "b"})
    http.get("/bars", params={"start": "a", "end": "b"})
    assert len(calls) == 4  # ranged calls are history: computed every time
    # Calling the function directly (internal use, tests) always computes.
    asyncio.run(bars(symbol="BTCUSDT"))
    assert len(calls) == 5
    assert orjson.loads(redis._live(f"live:v:{result_key(f'{bars.__module__}.{bars.__qualname__}', {'symbol': 'BTCUSDT', 'start': None, 'end': None})}"))["call"] == 1
