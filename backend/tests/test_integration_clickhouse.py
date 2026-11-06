"""Read-only checks of the footprint API against real trades stored in ClickHouse.

Opt in with ORDERFLOW_INTEGRATION=1 (and the usual CLICKHOUSE_* settings). Nothing is
written: each check recomputes the same numbers from the raw `trades` table and compares.
"""

import asyncio
import os
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

import app.api as api
from app.footprint import aggregation_to_units, bucket_price_units, price_to_units, session_start_for

pytestmark = pytest.mark.skipif(os.environ.get("ORDERFLOW_INTEGRATION") != "1", reason="set ORDERFLOW_INTEGRATION=1")

INTERVAL = "5m"
SECONDS = 300
CANDLES = 6


def closed_window() -> tuple[datetime, datetime]:
    """The last CANDLES fully closed 5m candles, so live inserts cannot change the answer."""
    now = int(datetime.now(timezone.utc).timestamp())
    end = now // SECONDS * SECONDS
    return datetime.fromtimestamp(end - CANDLES * SECONDS, timezone.utc), datetime.fromtimestamp(end, timezone.utc)


def raw_trades(start: datetime, end: datetime) -> list[tuple[datetime, Decimal, Decimal, str]]:
    ch = api.client()
    try:
        result = ch.query(
            """
            SELECT event_time, price, quantity, aggressor_side FROM trades
            WHERE symbol={symbol:String} AND exchange={exchange:String}
              AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
            ORDER BY event_time
            """,
            parameters={"symbol": api.settings.symbol, "exchange": api.settings.exchange, "start": start, "end": end},
        )
        return [
            (
                event_time if event_time.tzinfo else event_time.replace(tzinfo=timezone.utc),
                Decimal(str(price)),
                Decimal(str(quantity)),
                side,
            )
            for event_time, price, quantity, side in result.result_rows
        ]
    finally:
        ch.close()


def call_footprint(aggregation: Decimal, start: datetime, end: datetime) -> dict:
    return asyncio.run(
        api.footprint(
            symbol=api.settings.symbol,
            interval=INTERVAL,
            candles=CANDLES,
            aggregation=str(aggregation),
            start=start,
            end=end,
            imbalance_ratio="3",
            stacked_minimum=3,
            value_area_percent="0.70",
            session_timezone="UTC",
            session_start_hour=0,
            include_sessions=True,
        )
    )


@pytest.fixture(scope="module")
def window():
    start, end = closed_window()
    trades = raw_trades(start, end)
    if not trades:
        pytest.skip("no stored trades in the last closed candles")
    return start, end, trades


@pytest.mark.parametrize("aggregation", api.DISPLAY_AGGREGATIONS, ids=str)
def test_footprint_matches_raw_trades(window, aggregation: Decimal) -> None:
    start, end, trades = window
    step_units = aggregation_to_units(aggregation)
    result = call_footprint(aggregation, start, end)
    assert len(result["bars"]) == CANDLES

    for bar in result["bars"]:
        bar_start = datetime.fromisoformat(bar["time"])
        in_bar = [trade for trade in trades if bar_start <= trade[0] < bar_start + timedelta(seconds=SECONDS)]
        bid = sum((qty for _, _, qty, side in in_bar if side == "SELL"), Decimal("0"))
        ask = sum((qty for _, _, qty, side in in_bar if side == "BUY"), Decimal("0"))
        rows = bar["rows"]
        assert sum((Decimal(row["bid"]) for row in rows), Decimal("0")) == bid
        assert sum((Decimal(row["ask"]) for row in rows), Decimal("0")) == ask
        assert Decimal(bar["delta"]) == ask - bid
        assert bar["trades"] == len(in_bar)
        if not in_bar:
            assert rows == [] and bar["open"] is None
            continue
        prices = [price for _, price, _, _ in in_bar]
        assert Decimal(bar["high"]) == max(prices)
        assert Decimal(bar["low"]) == min(prices)
        # Every raw trade lands in exactly the floor bucket the API reports.
        expected_rows = {bucket_price_units(price_to_units(price), step_units) for price in prices}
        assert {price_to_units(Decimal(row["price"])) for row in rows} == expected_rows
        assert all(price_to_units(Decimal(row["price"])) % step_units == 0 for row in rows)


def test_session_profile_covers_the_whole_session(window) -> None:
    start, end, _ = window
    result = call_footprint(Decimal("1.00"), start, end)
    profile = result["session_profiles"][-1]
    session_start = session_start_for(datetime.fromisoformat(result["bars"][-1]["time"]), "UTC", 0)
    assert datetime.fromisoformat(profile["start"]) == session_start
    session_trades = raw_trades(session_start, end)
    assert Decimal(profile["volume"]) == sum((qty for _, _, qty, _ in session_trades), Decimal("0"))


def test_session_cvd_matches_raw_delta_from_session_start(window) -> None:
    start, end, _ = window
    result = call_footprint(Decimal("1.00"), start, end)
    for bar in result["bars"]:
        bar_end = datetime.fromisoformat(bar["time"]) + timedelta(seconds=SECONDS)
        session_start = session_start_for(datetime.fromisoformat(bar["time"]), "UTC", 0)
        session_trades = raw_trades(session_start, bar_end)
        expected = sum((qty if side == "BUY" else -qty for _, _, qty, side in session_trades), Decimal("0"))
        assert Decimal(bar["session_cvd"]) == expected


def raw_books(start: datetime, end: datetime) -> list[tuple[datetime, list, list, list, list]]:
    ch = api.client()
    try:
        result = ch.query(
            """
            SELECT event_time, bid_prices, bid_quantities, ask_prices, ask_quantities FROM orderbook_snapshots
            WHERE symbol={symbol:String} AND exchange={exchange:String}
              AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
            """,
            parameters={"symbol": api.settings.symbol, "exchange": api.settings.exchange, "start": start, "end": end},
        )
        return [
            (t if t.tzinfo else t.replace(tzinfo=timezone.utc), bp, bq, ap, aq)
            for t, bp, bq, ap, aq in result.result_rows
        ]
    finally:
        ch.close()


@pytest.mark.parametrize("aggregation", [Decimal("0.10"), Decimal("1.00"), Decimal("5.00")], ids=str)
def test_heatmap_matches_raw_order_book_snapshots(aggregation: Decimal) -> None:
    now = int(datetime.now(timezone.utc).timestamp())
    end = datetime.fromtimestamp(now // 60 * 60, timezone.utc)  # last closed minute
    start = end - timedelta(minutes=2)
    books = raw_books(start, end)
    if not books:
        pytest.skip("no stored order book snapshots in the last closed minutes")
    slices, slice_seconds = 6, 10
    result = asyncio.run(
        api.heatmap(symbol=api.settings.symbol, interval="1m", candles=2, aggregation=str(aggregation),
                    slices=slices, start=start, end=end)
    )
    step_units = aggregation_to_units(aggregation)
    expected: dict[tuple[int, str], list[Decimal]] = {}
    counts: dict[int, int] = {}
    for event_time, bid_prices, bid_quantities, ask_prices, ask_quantities in books:
        index = int((event_time - start).total_seconds() // slice_seconds)
        counts[index] = counts.get(index, 0) + 1
        for side, prices, quantities in ((0, bid_prices, bid_quantities), (1, ask_prices, ask_quantities)):
            for price, quantity in zip(prices, quantities):
                row = bucket_price_units(price_to_units(Decimal(str(price))), step_units)
                key = (index, api.units_string(row))
                expected.setdefault(key, [Decimal("0"), Decimal("0")])[side] += Decimal(str(quantity))
    assert [item["snapshots"] for item in result["slices"]] == [counts.get(i, 0) for i in range(len(result["slices"]))]
    quantum = Decimal("0.00000001")
    actual = {(index, price): (Decimal(bid), Decimal(ask)) for index, price, bid, ask in result["cells"]}
    assert set(actual) == set(expected)
    for key, (bid_sum, ask_sum) in expected.items():
        n = counts[key[0]]
        assert actual[key] == ((bid_sum / n).quantize(quantum), (ask_sum / n).quantize(quantum))


def test_large_orders_match_raw_fills_grouped_by_time_and_side(window) -> None:
    start, end, trades = window
    result = asyncio.run(
        api.large_orders(symbol=api.settings.symbol, interval=INTERVAL, candles=CANDLES, start=start, end=end,
                         min_quantity="0.05", limit=10000)
    )
    groups: dict[tuple[datetime, str], list[tuple[Decimal, Decimal]]] = {}
    for event_time, price, quantity, side in trades:
        groups.setdefault((event_time, side), []).append((price, quantity))
    expected = {
        (event_time.isoformat(), side): (sum(q for _, q in fills), len(fills), min(p for p, _ in fills), max(p for p, _ in fills))
        for (event_time, side), fills in groups.items()
        if sum(q for _, q in fills) >= Decimal("0.05")
    }
    actual = {
        (order["event_time"], order["aggressor_side"]): (Decimal(order["quantity"]), order["fills"], Decimal(order["low"]), Decimal(order["high"]))
        for order in result["orders"]
    }
    assert actual == expected
    for order in result["orders"]:
        assert Decimal(order["low"]) <= Decimal(order["vwap"]) <= Decimal(order["high"])


def test_feed_gaps_match_silences_in_raw_order_book_stream() -> None:
    end = datetime.now(timezone.utc).replace(microsecond=0)
    start = end - timedelta(hours=6)
    result = asyncio.run(
        api.feed_gaps(symbol=api.settings.symbol, interval="1h", candles=6, start=start, end=end, min_gap_seconds=10)
    )
    times = sorted({book[0] for book in raw_books(datetime.fromisoformat(result["range"]["start"]), datetime.fromisoformat(result["range"]["end"]))})
    if len(times) < 2:
        pytest.skip("not enough stored order book snapshots")
    expected = [
        (previous.isoformat(), following.isoformat())
        for previous, following in zip(times, times[1:])
        if (following - previous).total_seconds() >= 10
    ]
    assert [(gap["start"], gap["end"]) for gap in result["gaps"]] == expected


@pytest.mark.parametrize("slice_seconds,aggregation", [(10, "0.10"), (60, "1.00"), (300, "5.00")])
def test_heatmap_rollup_equals_raw_snapshot_scan(slice_seconds: int, aggregation: str) -> None:
    now = int(datetime.now(timezone.utc).timestamp())
    # Closed 10 s buckets only, so a live insert cannot land between the two queries.
    end = datetime.fromtimestamp((now - 20) // 300 * 300, timezone.utc)
    start = end - timedelta(hours=2)
    units = aggregation_to_units(Decimal(aggregation))
    kwargs = {"symbol": api.settings.symbol, "slice_seconds": slice_seconds, "start": start, "end": end, "aggregation_units": units}
    raw_counts, raw_cells = api.query_heatmap_raw(**kwargs)
    if not raw_counts:
        pytest.skip("no stored order book snapshots in the window")
    rollup_counts, rollup_cells = api.query_heatmap_rollup(**kwargs)
    assert rollup_counts == raw_counts
    assert sorted(rollup_cells) == sorted(raw_cells)


def call_signals(interval: str, candles: int, start: datetime, end: datetime) -> dict:
    return asyncio.run(
        api.signals(symbol=api.settings.symbol, interval=interval, candles=candles, aggregation="1.00",
                    start=start, end=end, session_timezone="UTC", session_start_hour=0)
    )


def test_signals_do_not_depend_on_the_requested_window() -> None:
    end = datetime.fromtimestamp(int(datetime.now(timezone.utc).timestamp()) // 300 * 300 - 3600, timezone.utc)
    wide = call_signals("5m", 60, end - timedelta(minutes=5 * 60), end)
    narrow = call_signals("5m", 20, end - timedelta(minutes=5 * 20), end)
    if not wide["signals"]:
        pytest.skip("no signals in the window")
    overlap = [signal for signal in wide["signals"] if datetime.fromisoformat(signal["time"]) >= end - timedelta(minutes=5 * 20)]
    assert narrow["signals"] == overlap
    assert not any(signal["provisional"] for signal in wide["signals"]), "closed historical bars are never provisional"


def test_signal_evidence_matches_the_footprint_rows() -> None:
    end = datetime.fromtimestamp(int(datetime.now(timezone.utc).timestamp()) // 300 * 300 - 3600, timezone.utc)
    start = end - timedelta(hours=8)
    result = call_signals("5m", 96, start, end)
    footprint = asyncio.run(
        api.footprint(symbol=api.settings.symbol, interval="5m", candles=96, aggregation="1.00", start=start, end=end,
                      imbalance_ratio="3", stacked_minimum=3, value_area_percent="0.70", session_timezone="UTC",
                      session_start_hour=0, include_sessions=False)
    )
    rows = {(bar["time"], row["price"]): row for bar in footprint["bars"] for row in bar["rows"]}
    bars = {bar["time"]: bar for bar in footprint["bars"]}
    checked = 0
    for signal in result["signals"]:
        bar = bars[signal["time"]]
        if signal["kind"] == "absorption":
            row = rows[(signal["time"], signal["price"])]
            side = "bid" if signal["direction"] == "bullish" else "ask"
            assert Decimal(signal["evidence"]["row_aggressive_volume"]) == Decimal(row[side])
            assert Decimal(signal["evidence"]["row_volume"]) == Decimal(row["volume"])
            checked += 1
        if signal["kind"] == "delta_divergence":
            assert Decimal(signal["evidence"]["bar_delta"]) == Decimal(bar["delta"])
            checked += 1
        if signal["kind"] == "liquidity_sweep":
            assert (Decimal(bar["high"]) > Decimal(signal["price"])) if signal["direction"] == "bearish" else (Decimal(bar["low"]) < Decimal(signal["price"]))
            checked += 1
    if not checked:
        pytest.skip("no absorption, divergence or sweep signals to check in the window")
