import asyncio
from datetime import datetime, timezone
from decimal import Decimal

import orjson
import pytest

import app.api as api
from app import live
from app.models import Trade


def trade_message(trade_id: int, price: str = "100.5") -> str:
    trade = Trade(
        event_time=datetime(2026, 1, 1, tzinfo=timezone.utc), received_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
        exchange="BINANCE_USDM", symbol="BTCUSDT", price=Decimal(price), quantity=Decimal("0.25"), quote_quantity=Decimal("25.125"),
        aggressor_side="BUY", buyer_is_maker=False, raw_payload="{}", trade_id=trade_id,
    )
    return orjson.dumps(trade.wire()).decode()


def test_live_trades_carry_the_trade_id_and_only_the_fields_the_terminal_uses() -> None:
    compact = orjson.loads(live.compact_trade(trade_message(42)))
    assert compact == {"type": "trade", "id": 42, "event_time": "2026-01-01T00:00:00+00:00", "price": "100.5", "quantity": "0.25", "aggressor_side": "BUY"}


def test_trades_queue_in_order_and_books_keep_only_the_newest_snapshot() -> None:
    subscriber = live.Subscriber(["trades:X:Y", "book:X:Y"])
    subscriber.push("trades:X:Y", '{"n":1}')
    subscriber.push("book:X:Y", '{"book":1}')
    subscriber.push("trades:X:Y", '{"n":2}')
    subscriber.push("book:X:Y", '{"book":2}')
    assert subscriber.take() == ['{"n":1}', '{"n":2}', '{"book":2}']
    assert subscriber.take() == []
    assert orjson.loads(live.batch_frame(['{"n":1}', '{"book":2}'])) == {"type": "batch", "items": [{"n": 1}, {"book": 2}]}


def test_hub_delivers_each_channel_to_its_subscribers_only() -> None:
    hub = live.LiveHub("redis://unused")
    trades = live.Subscriber(["trades:BINANCE_USDM:BTCUSDT"])
    alerts = live.Subscriber(["alerts:7"])
    hub.add(trades)
    hub.add(alerts)
    hub.dispatch("trades:BINANCE_USDM:BTCUSDT", trade_message(1))
    hub.dispatch("alerts:8", '{"type":"alert"}')
    hub.dispatch("alerts:7", '{"type":"alert"}')
    assert [orjson.loads(item)["id"] for item in trades.take()] == [1]
    assert alerts.take() == ['{"type":"alert"}']
    hub.remove(trades)
    hub.dispatch("trades:BINANCE_USDM:BTCUSDT", trade_message(2))
    assert trades.take() == []
    assert "trades:BINANCE_USDM:BTCUSDT" not in hub.subscribers


def test_pump_sends_one_frame_per_batch_and_stops_a_socket_that_fell_behind(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(live, "BATCH_SECONDS", 0.01)

    async def run() -> None:
        hub = live.LiveHub("redis://unused")
        subscriber = live.Subscriber(["trades:X:Y"])
        frames: list[str] = []

        async def send(text: str) -> None:
            frames.append(text)

        pump = asyncio.create_task(hub.pump(subscriber, send))
        for n in range(3):
            subscriber.push("trades:X:Y", f'{{"n":{n}}}')
        await asyncio.sleep(0.05)
        assert len(frames) == 1
        assert [item["n"] for item in orjson.loads(frames[0])["items"]] == [0, 1, 2]

        monkeypatch.setattr(live, "MAX_PENDING", 2)
        for n in range(3):
            subscriber.push("trades:X:Y", f'{{"n":{n}}}')
        with pytest.raises(OverflowError):
            await asyncio.wait_for(pump, 1)

    asyncio.run(run())


def test_identical_live_requests_share_one_computation_and_failures_are_not_reused() -> None:
    async def run() -> None:
        calls = 0

        async def compute() -> dict:
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.01)
            return {"call": calls}

        results = await asyncio.gather(*(live.shared_result(("k",), compute) for _ in range(5)))
        assert calls == 1 and all(result == {"call": 1} for result in results)
        assert await live.shared_result(("k",), compute) == {"call": 1}  # within the TTL

        async def fail() -> dict:
            raise RuntimeError("database down")

        with pytest.raises(RuntimeError):
            await live.shared_result(("bad",), fail)
        assert ("bad",) not in live._shared
        assert await live.shared_result(("bad",), compute) == {"call": 2}

    asyncio.run(run())


def test_requests_with_a_range_are_never_shared() -> None:
    calls = []

    @live.shared_when_live
    async def endpoint(start=None, end=None, value=0):
        calls.append(value)
        return value

    async def run() -> None:
        await endpoint(start=None, end=None, value=1)
        await endpoint(start=None, end=None, value=1)
        await endpoint(start=1, end=2, value=1)
        await endpoint(start=1, end=2, value=1)

    asyncio.run(run())
    assert calls == [1, 1, 1]


def test_forming_bar_includes_the_trade_watermark_session_cvd_and_vwap(monkeypatch: pytest.MonkeyPatch) -> None:
    forming_calls = []

    def fake_forming(**kwargs):
        forming_calls.append(kwargs)
        levels = [api.PriceLevel(10_000_000_000, Decimal("1"), Decimal("4")), api.PriceLevel(10_100_000_000, Decimal("2"), Decimal("3"))]
        stats = (Decimal("100.2"), Decimal("101.4"), Decimal("100"), Decimal("101"), 7)
        return 991, stats, levels, (10.0, 1005.0, 101005.0)

    monkeypatch.setattr(api, "query_forming_bar", fake_forming)
    monkeypatch.setattr(api, "query_delta", lambda **kwargs: Decimal("-1.5"))
    monkeypatch.setattr(api, "query_moments", lambda **kwargs: (10.0, 995.0, 99015.0))
    monkeypatch.setattr(api.time, "time", lambda: datetime(2026, 1, 1, 10, 7, 30, tzinfo=timezone.utc).timestamp())
    result = asyncio.run(api.footprint_live(
        symbol="BTCUSDT", exchange="BINANCE_USDM", interval="5m", aggregation="1.00", imbalance_ratio="3", stacked_minimum=3,
        value_area_percent="0.70", session_timezone="UTC", session_start_hour=0,
    ))
    assert forming_calls[0]["start"] == datetime(2026, 1, 1, 10, 5, tzinfo=timezone.utc)
    assert result["bar_end"] == "2026-01-01T10:10:00+00:00"
    assert result["last_trade_id"] == 991
    bar = result["bar"]
    assert (bar["open"], bar["close"], bar["trades"], bar["volume"], bar["delta"]) == ("100.2", "101", 7, "10", "4")
    # Session CVD = delta before the bar (-1.5) + the bar's delta (7 - 3).
    assert bar["session_cvd"] == "2.5"
    assert result["session"]["delta_before"] == "-1.5"
    # Moments add up across the session: VWAP = (995 + 1005) / (10 + 10).
    assert result["session"]["moments"] == [20.0, 2000.0, 200020.0]
    assert (bar["vwap"], bar["vwap_sd"]) == ("100.00", "1.00")
    assert bar["session_start"] == "2026-01-01T00:00:00+00:00"
