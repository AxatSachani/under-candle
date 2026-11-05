import asyncio
from datetime import datetime, timezone
from decimal import Decimal

import pytest
from fastapi import HTTPException

import app.api as api
from app.api import parse_aggregation, resolve_range


def test_all_tick_multiple_aggregations_are_accepted() -> None:
    for value in ("0.10", "0.20", "0.50", "1.00", "2.00", "5.00", "10.00", "25.00"):
        assert parse_aggregation(value) > 0


@pytest.mark.parametrize("value", ["3", "0.25", "0.05"])
def test_unsupported_aggregation_returns_validation_error(value: str) -> None:
    # 0.25 and 0.05 are not whole multiples of the 0.1 tick.
    with pytest.raises(HTTPException) as raised:
        parse_aggregation(value)
    assert raised.value.status_code == 422
    assert "0.25" not in raised.value.detail["allowed"]


def test_market_status_publishes_the_same_row_sizes_the_api_accepts() -> None:
    status = asyncio.run(api.market_status())
    assert status["display_aggregations"] == ["0.1", "0.2", "0.5", "1", "2", "5", "10", "25"]
    assert status["display_aggregation_default"] == "1"
    for value in status["display_aggregations"]:
        parse_aggregation(value)


def test_historical_range_includes_last_partial_bucket_and_uses_exclusive_end() -> None:
    start = datetime(2026, 1, 1, 0, 1, tzinfo=timezone.utc)
    end = datetime(2026, 1, 1, 0, 11, tzinfo=timezone.utc)
    first, exclusive_end = resolve_range(interval_seconds=300, candles=24, start=start, end=end)
    assert first == int(datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp())
    assert exclusive_end == int(end.timestamp())


def test_range_requires_both_boundaries() -> None:
    with pytest.raises(HTTPException) as raised:
        resolve_range(
            interval_seconds=60,
            candles=24,
            start=datetime(2026, 1, 1, tzinfo=timezone.utc),
            end=None,
        )
    assert raised.value.status_code == 422


def test_footprint_response_serializes_decimals_and_calculation_flags(monkeypatch) -> None:
    async def run() -> None:
        monkeypatch.setattr(
            api,
            "query_aggregated_rows",
            lambda **_: [
                (datetime(2026, 1, 1, tzinfo=timezone.utc), 10_000_000_000, Decimal("3"), Decimal("1")),
                (datetime(2026, 1, 1, tzinfo=timezone.utc), 10_100_000_000, Decimal("3"), Decimal("9")),
            ],
        )
        monkeypatch.setattr(
            api,
            "query_bar_stats",
            lambda **_: {
                datetime(2026, 1, 1, tzinfo=timezone.utc): (
                    Decimal("100.5"), Decimal("101.9"), Decimal("100.1"), Decimal("101.2"), 4
                )
            },
        )
        profile_calls = []

        def fake_profile(**kwargs):
            profile_calls.append(kwargs)
            return [
                api.PriceLevel(10_000_000_000, Decimal("5"), Decimal("1")),
                api.PriceLevel(10_100_000_000, Decimal("3"), Decimal("20")),
            ]

        monkeypatch.setattr(api, "query_price_profile", fake_profile)
        result = await api.footprint(
            symbol="BTCUSDT",
            interval="1m",
            candles=1,
            aggregation="1.00",
            start=datetime(2026, 1, 1, tzinfo=timezone.utc),
            end=datetime(2026, 1, 1, 0, 1, tzinfo=timezone.utc),
            imbalance_ratio="3",
            stacked_minimum=2,
            value_area_percent="0.70",
            session_timezone="UTC",
            session_start_hour=0,
            include_sessions=True,
        )
        assert result["raw_prices_preserved"] is True
        assert result["bars"][0]["rows"][0]["price"] == "100"
        assert result["bars"][0]["rows"][1]["buy_imbalance"] is True
        # Session profile comes from the full-session query, not just the loaded bar.
        profile = result["session_profiles"][0]
        assert profile["poc"] == "101"
        assert profile["volume"] == "29"
        assert profile["covered_end"] == "2026-01-01T00:01:00+00:00"
        assert profile["complete"] is False
        assert profile_calls[0]["start"] == datetime(2026, 1, 1, tzinfo=timezone.utc)
        bar = result["bars"][0]
        assert (bar["open"], bar["high"], bar["low"], bar["close"], bar["trades"]) == (
            "100.5", "101.9", "100.1", "101.2", 4
        )

    asyncio.run(run())
