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
from app.footprint import DISPLAY_AGGREGATIONS, aggregation_to_units, bucket_price_units, price_to_units, session_start_for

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


@pytest.mark.parametrize("aggregation", DISPLAY_AGGREGATIONS, ids=str)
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
