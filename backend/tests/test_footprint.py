from datetime import datetime, timezone
from decimal import Decimal

import pytest

from app.footprint import (
    PriceLevel,
    aggregation_to_units,
    bucket_price_units,
    build_bar,
    build_sessions,
    calculate_value_area,
    default_aggregation,
    supported_aggregations,
    enrich_levels,
)


def level(price: int, bid: str, ask: str) -> PriceLevel:
    return PriceLevel(price, Decimal(bid), Decimal(ask))


def test_aggregation_buckets_use_integer_units_for_positive_and_negative_prices() -> None:
    step = aggregation_to_units(Decimal("0.25"))
    assert step == 25_000_000
    assert bucket_price_units(8_051_224_999_999, step) == 8_051_200_000_000
    assert bucket_price_units(-1, step) == -25_000_000


def test_diagonal_and_stacked_buy_imbalances_require_adjacent_price_steps() -> None:
    rows = [
        level(100, "3", "1"),
        level(200, "3", "9"),
        level(300, "3", "9"),
        level(400, "3", "9"),
        level(600, "3", "99"),  # Gap: this cannot compare to the 400 level.
    ]
    enriched = enrich_levels(rows, price_step_units=100, stacked_minimum=3)
    assert [row.buy_imbalance for row in enriched] == [False, True, True, True, False]
    assert [row.buy_stacked for row in enriched] == [False, True, True, True, False]
    assert not any(row.sell_imbalance for row in enriched)


def test_diagonal_sell_imbalance_uses_ask_above_current_level() -> None:
    rows = [level(100, "9", "3"), level(200, "1", "3")]
    enriched = enrich_levels(rows, price_step_units=100)
    assert enriched[0].sell_imbalance is True
    assert enriched[1].sell_imbalance is False


def test_value_area_expands_from_poc_and_chooses_lower_price_on_ties() -> None:
    rows = (level(100, "0", "30"), level(200, "0", "40"), level(300, "0", "30"))
    assert calculate_value_area(rows, Decimal("0.70")) == (200, 200, 100)


def test_empty_bar_has_no_poc_or_value_area() -> None:
    bar = build_bar(datetime(2026, 1, 1, tzinfo=timezone.utc), (), price_step_units=100)
    assert bar.poc_units is None
    assert bar.vah_units is None
    assert bar.val_units is None
    assert bar.volume == Decimal("0")


def test_bar_calculates_delta_poc_and_value_area_with_deterministic_ties() -> None:
    bar = build_bar(
        datetime(2026, 1, 1, tzinfo=timezone.utc),
        [level(100, "2", "4"), level(200, "4", "2"), level(300, "1", "1")],
        price_step_units=100,
    )
    assert bar.volume == Decimal("14")
    assert bar.delta == Decimal("0")
    assert bar.poc_units == 100
    assert bar.val_units == 100
    assert bar.vah_units == 200
    assert bar.levels[0].is_poc is True


def test_session_profile_uses_configured_utc_session_boundary() -> None:
    first = build_bar(
        datetime(2026, 1, 1, 23, 0, tzinfo=timezone.utc),
        [level(100, "1", "2")],
        price_step_units=100,
    )
    second = build_bar(
        datetime(2026, 1, 2, 1, 0, tzinfo=timezone.utc),
        [level(200, "3", "1")],
        price_step_units=100,
    )
    sessions = build_sessions([first, second], price_step_units=100, session_timezone="UTC", session_start_hour=0)
    assert len(sessions) == 2
    assert sessions[0].start == datetime(2026, 1, 1, tzinfo=timezone.utc)
    assert sessions[1].poc_units == 200


@pytest.mark.parametrize("aggregation", ["0", "-1", "0.000000001"])
def test_invalid_aggregation_units_are_rejected(aggregation: str) -> None:
    with pytest.raises(ValueError):
        aggregation_to_units(Decimal(aggregation))


def test_supported_aggregations_keep_only_whole_tick_multiples() -> None:
    assert supported_aggregations(Decimal("0.1")) == tuple(
        Decimal(value) for value in ("0.10", "0.20", "0.50", "1.00", "2.00", "5.00", "10.00", "25.00")
    )
    # A finer tick (ETH) gets finer rows.
    assert supported_aggregations(Decimal("0.01")) == tuple(
        Decimal(value) for value in ("0.01", "0.02", "0.05", "0.1", "0.2", "0.5", "1", "2.5")
    )
    # Every supported row holds the same number of ticks.
    for tick in (Decimal("0.1"), Decimal("0.01"), Decimal("0.00001")):
        tick_units = aggregation_to_units(tick)
        for aggregation in supported_aggregations(tick):
            assert aggregation_to_units(aggregation) % tick_units == 0


def test_each_market_opens_at_ten_ticks_and_bad_ticks_are_rejected() -> None:
    assert default_aggregation(Decimal("0.1")) == Decimal("1")
    assert default_aggregation(Decimal("0.01")) == Decimal("0.1")
    with pytest.raises(ValueError):
        supported_aggregations(Decimal("0"))
    with pytest.raises(ValueError):
        supported_aggregations(Decimal("0.000000001"))
