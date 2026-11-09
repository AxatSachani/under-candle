import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import orjson
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app.derivatives_api as derivatives_api
from app.auth import User, require_user
from app.markets import MARKETS
from app.providers import binance_derivatives as module
from app.providers.binance_derivatives import BinanceDerivatives, parse_liquidation, parse_mark

MARKET = next(market for market in MARKETS.values() if market.symbol == "BTCUSDT")
NOW = datetime(2026, 11, 9, 12, 0, tzinfo=timezone.utc)


def force_order(**overrides) -> dict:
    order = {"s": "BTCUSDT", "S": "SELL", "o": "LIMIT", "f": "IOC", "q": "0.016", "p": "74088.90", "ap": "74381.10", "X": "FILLED", "l": "0.016", "z": "0.016", "T": 1794234775000}
    order.update(overrides)
    return {"e": "forceOrder", "E": 1794234775101, "o": order}


def mark_update(**overrides) -> dict:
    event = {"e": "markPriceUpdate", "E": 1794234775001, "s": "BTCUSDT", "p": "74383.56802849", "i": "74423.87152174", "P": "74590.4", "r": "0.00010000", "T": 1794240000000}
    event.update(overrides)
    return event


def test_a_liquidation_keeps_exact_values_and_which_side_was_liquidated() -> None:
    liquidation = parse_liquidation(force_order(), MARKET, NOW)
    assert (liquidation.side, liquidation.quantity, liquidation.avg_price, liquidation.price) == ("SELL", Decimal("0.016"), Decimal("74381.10"), Decimal("74088.90"))
    assert liquidation.event_time == datetime.fromtimestamp(1794234775, timezone.utc)
    # The wire form is what the chart draws: the fill price and size, and the side forced.
    assert liquidation.wire() == {"type": "liquidation", "event_time": liquidation.event_time.isoformat(), "exchange": MARKET.exchange,
                                  "symbol": "BTCUSDT", "side": "SELL", "price": "74381.10", "quantity": "0.016"}
    # No average price (not filled yet): the order price stands in.
    assert parse_liquidation(force_order(ap="0"), MARKET, NOW).avg_price == Decimal("74088.90")


@pytest.mark.parametrize("bad", [{"s": "ETHUSDT"}, {"S": "HOLD"}, {"z": "0"}, {"p": "-1"}, {"z": "NaN"}, {"T": "soon"}])
def test_malformed_or_foreign_liquidations_are_refused(bad) -> None:
    with pytest.raises((ValueError, ArithmeticError, TypeError)):
        parse_liquidation(force_order(**bad), MARKET, NOW)


def test_mark_price_updates_carry_funding_and_the_next_settlement() -> None:
    mark = parse_mark(mark_update(), MARKET)
    assert (mark.mark_price, mark.index_price, mark.funding_rate) == (Decimal("74383.56802849"), Decimal("74423.87152174"), Decimal("0.00010000"))
    assert mark.next_funding_time == datetime.fromtimestamp(1794240000, timezone.utc)
    with pytest.raises(ValueError):
        parse_mark(mark_update(s="ETHUSDT"), MARKET)


class FakeStorage:
    def __init__(self) -> None:
        self.liquidations, self.marks, self.interest, self.funding = [], [], [], []
        self.ch = None

    async def save_liquidation(self, liquidation) -> None:
        self.liquidations.append(liquidation)

    async def save_mark(self, mark, live) -> None:
        self.marks.append((mark, live))

    async def save_open_interest(self, exchange, symbol, rows, source) -> None:
        self.interest.append((source, rows))

    async def save_funding(self, exchange, symbol, rows) -> None:
        self.funding.append(rows)


def test_the_stream_stores_liquidations_and_marks_and_counts_what_it_rejects() -> None:
    async def run() -> None:
        storage = FakeStorage()
        feed = BinanceDerivatives(storage, MARKET, lambda: None)
        feed.open_interest = (NOW, Decimal("81234.5"))
        await feed.handle(force_order())
        await feed.handle(mark_update())
        await feed.handle({"e": "forceOrder", "o": {"s": "BTCUSDT"}})  # incomplete
        await feed.handle({"e": "somethingElse"})
        await feed.handle("not json")
        assert [item.side for item in storage.liquidations] == ["SELL"] and feed.liquidations == 1
        mark, live = storage.marks[0]
        assert live["type"] == "derivatives" and live["open_interest"] == "81234.5" and live["funding_rate"] == "0.00010000"
        assert feed.rejected == 3 and feed.status()["mark_price"] == "74383.56802849"

    asyncio.run(run())


def test_open_interest_history_is_paged_from_where_the_stored_history_ends(monkeypatch) -> None:
    async def run() -> None:
        storage = FakeStorage()
        feed = BinanceDerivatives(storage, MARKET, lambda: None)
        now = datetime.now(timezone.utc).replace(microsecond=0)
        last_stored = now - timedelta(hours=60)
        monkeypatch.setattr(feed, "_stored_last", lambda table, condition="": last_stored)
        requests = []

        async def fake_get(path, parameters):
            requests.append(parameters)
            start = datetime.fromtimestamp(parameters["startTime"] / 1000, timezone.utc)
            end = datetime.fromtimestamp(parameters["endTime"] / 1000, timezone.utc)
            points, moment = [], start
            while moment <= end and len(points) < parameters["limit"]:
                points.append({"timestamp": int(moment.timestamp() * 1000), "sumOpenInterest": "80000.5"})
                moment += timedelta(minutes=5)
            return points

        monkeypatch.setattr(feed, "_get", fake_get)
        real_sleep = asyncio.sleep
        monkeypatch.setattr(module.asyncio, "sleep", lambda _seconds: real_sleep(0))
        await feed.import_open_interest_history()
        times = [moment for _, rows in storage.interest for moment, _ in rows]
        # Starts right after the stored history, 5 minutes apart, no duplicates, up to now.
        assert times[0] == last_stored + timedelta(minutes=5) and len(times) == len(set(times))
        assert all(later - earlier == timedelta(minutes=5) for earlier, later in zip(times, times[1:]))
        assert now - times[-1] <= timedelta(minutes=10)
        assert len(requests) == 2  # 60 h of 5-minute points: two pages of at most 500
        assert all(source == "history" for source, _ in storage.interest)

    asyncio.run(run())


def test_the_endpoints_report_totals_per_candle_and_say_what_liquidations_cover(monkeypatch) -> None:
    bucket = datetime(2026, 11, 9, 11, 55, tzinfo=timezone.utc)
    # ClickHouse returns bucket and settlement times without a timezone: they must leave as UTC.
    naive = bucket.replace(tzinfo=None)
    monkeypatch.setattr(derivatives_api, "query_liquidations", lambda **_: (
        [(naive + timedelta(seconds=30), "SELL", Decimal("74381.1"), Decimal("0.016"))],
        [(naive, Decimal("0.016"), Decimal("0"), Decimal("1190.0976"), Decimal("0"), 1, 0)],
    ))
    monkeypatch.setattr(derivatives_api, "query_derivatives", lambda **_: (
        [(naive, Decimal("81234.5"))], Decimal("81000"),
        [(naive, Decimal("74383.5"), Decimal("74423.8"), Decimal("0.0001"), datetime(2026, 11, 9, 16))],
        [],
    ))
    app = FastAPI()
    app.include_router(derivatives_api.router)
    app.dependency_overrides[require_user] = lambda: User("1", "a@b.c", "A", "", "user")
    http = TestClient(app)
    body = http.get("/api/v1/liquidations", params={"interval": "5m", "candles": 10, "start": (bucket - timedelta(minutes=45)).isoformat(), "end": (bucket + timedelta(minutes=5)).isoformat()}).json()
    assert body["liquidations"][0] == {"event_time": (bucket + timedelta(seconds=30)).isoformat(), "side": "SELL", "liquidated": "long", "price": "74381.1", "quantity": "0.016"}
    assert body["bars"] == [{"time": bucket.isoformat(), "long_quantity": "0.016", "short_quantity": "0", "long_usd": "1190.0976", "short_usd": "0", "long_count": 1, "short_count": 0}]
    assert "lower bound" in body["coverage"]
    body = http.get("/api/v1/derivatives", params={"interval": "5m", "candles": 10, "start": (bucket - timedelta(minutes=45)).isoformat(), "end": (bucket + timedelta(minutes=5)).isoformat()}).json()
    assert body["open_interest_before"] == "81000"
    assert body["bars"] == [{"time": bucket.isoformat(), "open_interest": "81234.5", "mark_price": "74383.5", "index_price": "74423.8", "funding_rate": "0.0001", "next_funding_time": "2026-11-09T16:00:00+00:00"}]
    assert http.get("/api/v1/liquidations", params={"symbol": "NOPEUSDT"}).status_code == 422


def test_spot_and_perp_cvd_run_per_session_and_spot_starts_where_it_was_recorded() -> None:
    perp, spot = "BINANCE_USDM", derivatives_api.SPOT_EXCHANGE
    day = datetime(2026, 11, 9, tzinfo=timezone.utc)
    hour = lambda h: day + timedelta(hours=h)  # noqa: E731
    flow = [
        (perp, hour(22), Decimal("10"), Decimal("15")),  # +5
        (spot, hour(22), Decimal("3"), Decimal("1")),    # -2 (before spot was fully recorded: hidden)
        (perp, hour(23), Decimal("4"), Decimal("2")),    # -2
        (spot, hour(23), Decimal("1"), Decimal("4")),    # +3
        (perp, hour(24), Decimal("0"), Decimal("7")),    # +7: a new UTC day, the CVD restarts
        (spot, hour(24), Decimal("2"), Decimal("1")),    # -1
    ]
    grid = [(perp, hour(h), Decimal(0), Decimal(0)) for h in (22, 23, 24, 25)]  # 01:00 has no trades
    before = [(perp, day, Decimal("100"), Decimal("120")), (spot, day, Decimal("5"), Decimal("6"))]
    rows = derivatives_api.spot_perp_rows(grid + flow, before, perp, spot_since=hour(22) + timedelta(minutes=20))
    assert [row["time"] for row in rows] == [hour(h).isoformat() for h in (22, 23, 24, 25)]
    assert [row["perp_cvd"] for row in rows] == ["25", "23", "7", "7"]  # 20 before the window, then per candle; reset at 00:00
    assert [row["perp_delta"] for row in rows] == ["5", "-2", "7", "0"]
    # 1 before the window, -2 in the partial first candle (counted, not shown), +3; reset at 00:00.
    assert [row["spot_cvd"] for row in rows] == [None, "2", "-1", "-1"]
    assert rows[0]["spot_delta"] is None and rows[1]["spot_volume"] == "5"
    # Without any spot recording, spot is null everywhere.
    assert all(row["spot_cvd"] is None for row in derivatives_api.spot_perp_rows(grid + flow, before, perp, spot_since=None))


def test_the_pulled_walls_endpoint_returns_utc_times_and_the_evidence(monkeypatch) -> None:
    when = datetime(2026, 11, 9, 11, 58, 30)  # as ClickHouse returns it: no timezone
    monkeypatch.setattr(derivatives_api, "query_pulled_walls", lambda **_: [
        (when, "bid", Decimal("74980"), Decimal("1"), Decimal("20"), Decimal("0.5"), 12_500, 3.3299999237060547, 6.659999847412109, Decimal("0.1"), Decimal("75005.5"), "1"),
    ])
    app = FastAPI()
    app.include_router(derivatives_api.router)
    app.dependency_overrides[require_user] = lambda: User("1", "a@b.c", "A", "", "user")
    body = TestClient(app).get("/api/v1/pulled-walls", params={"interval": "5m", "candles": 10}).json()
    assert body["pulled_walls"] == [{
        "event_time": "2026-11-09T11:58:30+00:00", "side": "bid", "row_price": "74980", "row_size": "1", "size_before": "20", "size_after": "0.5",
        "rested_ms": 12_500, "distance_bps": 3.33, "formed_distance_bps": 6.66, "traded": "0.1", "mid_price": "75005.5", "rules": "1",
    }]
    assert "not a verdict" in body["coverage"]
