"""Deterministic order-flow calculations independent of storage and HTTP."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal
from itertools import groupby
from typing import Iterable, Literal
from zoneinfo import ZoneInfo

Side = Literal["BUY", "SELL"]

# Candidate display row sizes. Only those that are a whole multiple of the instrument
# tick are offered (see supported_aggregations): a row size like 0.25 on a 0.10 tick
# would alternate 3- and 2-tick rows, inflating every other row's volume and biasing
# POC and diagonal imbalance.
CANDIDATE_AGGREGATIONS = (
    Decimal("0.10"),
    Decimal("0.20"),
    Decimal("0.25"),
    Decimal("0.50"),
    Decimal("1.00"),
    Decimal("2.00"),
    Decimal("5.00"),
    Decimal("10.00"),
    Decimal("25.00"),
)
DEFAULT_DISPLAY_AGGREGATION = Decimal("1.00")
DEFAULT_IMBALANCE_RATIO = Decimal("3")
DEFAULT_STACKED_MINIMUM = 3
DEFAULT_VALUE_AREA_PERCENT = Decimal("0.70")
PRICE_SCALE = Decimal("100000000")


@dataclass(frozen=True, slots=True)
class PriceLevel:
    """One display-aggregated price row. Amounts remain Decimal until serialization."""

    price_units: int
    bid: Decimal
    ask: Decimal
    buy_imbalance: bool = False
    sell_imbalance: bool = False
    buy_stacked: bool = False
    sell_stacked: bool = False
    is_poc: bool = False

    @property
    def volume(self) -> Decimal:
        return self.bid + self.ask

    @property
    def delta(self) -> Decimal:
        return self.ask - self.bid


@dataclass(frozen=True, slots=True)
class FootprintBar:
    start: datetime
    levels: tuple[PriceLevel, ...]
    poc_units: int | None
    vah_units: int | None
    val_units: int | None
    volume: Decimal
    delta: Decimal


@dataclass(frozen=True, slots=True)
class SessionProfile:
    start: datetime
    end: datetime
    levels: tuple[PriceLevel, ...]
    poc_units: int | None
    vah_units: int | None
    val_units: int | None
    volume: Decimal


def supported_aggregations(price_tick: Decimal) -> tuple[Decimal, ...]:
    """Candidate row sizes that hold a whole number of ticks, so every row spans equal price."""
    if price_tick <= 0:
        raise ValueError("price_tick must be positive")
    tick_units = aggregation_to_units(price_tick)
    supported = tuple(
        aggregation for aggregation in CANDIDATE_AGGREGATIONS
        if aggregation_to_units(aggregation) % tick_units == 0
    )
    if DEFAULT_DISPLAY_AGGREGATION not in supported:
        raise ValueError(f"default aggregation {DEFAULT_DISPLAY_AGGREGATION} is not a multiple of tick {price_tick}")
    return supported


def aggregation_to_units(aggregation: Decimal) -> int:
    """Convert a positive display increment to exact 1e-8 price units."""
    units = aggregation * PRICE_SCALE
    if aggregation <= 0 or units != units.to_integral_value():
        raise ValueError("aggregation must be a positive decimal with at most eight places")
    return int(units)


def price_to_units(price: Decimal) -> int:
    units = price * PRICE_SCALE
    if units != units.to_integral_value():
        raise ValueError("price has more than eight decimal places")
    return int(units)


def units_to_price(units: int) -> Decimal:
    return Decimal(units) / PRICE_SCALE


def bucket_price_units(price_units: int, aggregation_units: int) -> int:
    """Floor division gives mathematically stable buckets for positive and negative prices."""
    if aggregation_units <= 0:
        raise ValueError("aggregation_units must be positive")
    return price_units // aggregation_units * aggregation_units


def _stacked_flags(flags: list[bool], minimum: int) -> list[bool]:
    """True for every member of a run of at least `minimum` consecutive True flags."""
    stacked = [False] * len(flags)
    run_start: int | None = None
    for index, active in enumerate(flags + [False]):
        if active and run_start is None:
            run_start = index
        elif not active and run_start is not None:
            if index - run_start >= minimum:
                stacked[run_start:index] = [True] * (index - run_start)
            run_start = None
    return stacked


def _enrich(
    levels: Iterable[PriceLevel],
    *,
    price_step_units: int,
    imbalance_ratio: Decimal,
    stacked_minimum: int,
    value_area_percent: Decimal | None,
) -> tuple[tuple[PriceLevel, ...], int | None, int | None, int | None]:
    """Sorted levels with imbalance, stacked and (optionally) POC flags, each built once."""
    if imbalance_ratio <= 0:
        raise ValueError("imbalance_ratio must be positive")
    if stacked_minimum < 2:
        raise ValueError("stacked_minimum must be at least two")
    if price_step_units <= 0:
        raise ValueError("price_step_units must be positive")
    ordered = sorted(levels, key=lambda level: level.price_units)
    by_price = {level.price_units: level for level in ordered}
    buy: list[bool] = []
    sell: list[bool] = []
    for level in ordered:
        lower = by_price.get(level.price_units - price_step_units)
        upper = by_price.get(level.price_units + price_step_units)
        buy.append(lower is not None and lower.bid > 0 and level.ask >= lower.bid * imbalance_ratio)
        sell.append(upper is not None and upper.ask > 0 and level.bid >= upper.ask * imbalance_ratio)
    buy_stacked = _stacked_flags(buy, stacked_minimum)
    sell_stacked = _stacked_flags(sell, stacked_minimum)
    poc = vah = val = None
    if value_area_percent is not None:
        # The value area depends only on volumes, which the flags do not change.
        poc, vah, val = calculate_value_area(tuple(ordered), value_area_percent)
    enriched = tuple(
        PriceLevel(
            level.price_units, level.bid, level.ask,
            buy_imbalance=buy[index], sell_imbalance=sell[index],
            buy_stacked=buy_stacked[index], sell_stacked=sell_stacked[index],
            is_poc=poc is not None and level.price_units == poc,
        )
        for index, level in enumerate(ordered)
    )
    return enriched, poc, vah, val


def enrich_levels(
    levels: Iterable[PriceLevel],
    *,
    price_step_units: int,
    imbalance_ratio: Decimal = DEFAULT_IMBALANCE_RATIO,
    stacked_minimum: int = DEFAULT_STACKED_MINIMUM,
) -> tuple[PriceLevel, ...]:
    """Apply diagonal and stacked imbalance flags to sorted aggregated price rows.

    A buy imbalance at price P compares ask(P) to bid(P-step). A sell imbalance
    compares bid(P) to ask(P+step). Missing counterpart rows cannot form an imbalance.
    """
    enriched, _, _, _ = _enrich(
        levels, price_step_units=price_step_units, imbalance_ratio=imbalance_ratio,
        stacked_minimum=stacked_minimum, value_area_percent=None,
    )
    return enriched


def _poc_index(levels: tuple[PriceLevel, ...]) -> int | None:
    if not levels:
        return None
    # Lowest price wins ties, keeping the result stable regardless of source row order.
    return max(range(len(levels)), key=lambda index: (levels[index].volume, -levels[index].price_units))


def calculate_value_area(
    levels: tuple[PriceLevel, ...], value_area_percent: Decimal = DEFAULT_VALUE_AREA_PERCENT
) -> tuple[int | None, int | None, int | None]:
    """Return POC, VAH, VAL using outward expansion from POC.

    The larger adjacent volume joins the area first. Equal adjacent volumes choose
    the lower price first. This documented rule makes ties reproducible.
    """
    if not Decimal("0") < value_area_percent <= Decimal("1"):
        raise ValueError("value_area_percent must be in (0, 1]")
    poc_index = _poc_index(levels)
    if poc_index is None:
        return None, None, None
    total = sum((level.volume for level in levels), Decimal("0"))
    if total <= 0:
        return None, None, None

    target = total * value_area_percent
    low = high = poc_index
    included = levels[poc_index].volume
    while included < target and (low > 0 or high < len(levels) - 1):
        lower_volume = levels[low - 1].volume if low > 0 else Decimal("-1")
        upper_volume = levels[high + 1].volume if high < len(levels) - 1 else Decimal("-1")
        if lower_volume >= upper_volume:
            low -= 1
            included += levels[low].volume
        else:
            high += 1
            included += levels[high].volume
    return levels[poc_index].price_units, levels[high].price_units, levels[low].price_units


def build_bar(
    start: datetime,
    levels: Iterable[PriceLevel],
    *,
    price_step_units: int,
    imbalance_ratio: Decimal = DEFAULT_IMBALANCE_RATIO,
    stacked_minimum: int = DEFAULT_STACKED_MINIMUM,
    value_area_percent: Decimal = DEFAULT_VALUE_AREA_PERCENT,
) -> FootprintBar:
    marked, poc, vah, val = _enrich(
        levels, price_step_units=price_step_units, imbalance_ratio=imbalance_ratio,
        stacked_minimum=stacked_minimum, value_area_percent=value_area_percent,
    )
    volume = sum((level.volume for level in marked), Decimal("0"))
    delta = sum((level.delta for level in marked), Decimal("0"))
    return FootprintBar(start, marked, poc, vah, val, volume, delta)


def session_start_for(value: datetime, session_timezone: str, session_start_hour: int) -> datetime:
    """Start (UTC) of the trading session containing `value`.

    A session runs for 24 hours from `session_start_hour` local time in `session_timezone`.
    """
    if not 0 <= session_start_hour <= 23:
        raise ValueError("session_start_hour must be between 0 and 23")
    local = value.astimezone(ZoneInfo(session_timezone))
    candidate = local.replace(hour=session_start_hour, minute=0, second=0, microsecond=0)
    if local < candidate:
        candidate -= timedelta(days=1)
    return candidate.astimezone(ZoneInfo("UTC"))


def build_profile(
    start: datetime,
    end: datetime,
    levels: Iterable[PriceLevel],
    *,
    price_step_units: int,
    imbalance_ratio: Decimal = DEFAULT_IMBALANCE_RATIO,
    stacked_minimum: int = DEFAULT_STACKED_MINIMUM,
    value_area_percent: Decimal = DEFAULT_VALUE_AREA_PERCENT,
) -> SessionProfile:
    """Volume profile with POC and value area for price rows already summed over [start, end)."""
    marked, poc, vah, val = _enrich(
        levels, price_step_units=price_step_units, imbalance_ratio=imbalance_ratio,
        stacked_minimum=stacked_minimum, value_area_percent=value_area_percent,
    )
    return SessionProfile(
        start=start,
        end=end,
        levels=marked,
        poc_units=poc,
        vah_units=vah,
        val_units=val,
        volume=sum((level.volume for level in marked), Decimal("0")),
    )


def build_sessions(
    bars: Iterable[FootprintBar],
    *,
    price_step_units: int,
    session_timezone: str,
    session_start_hour: int,
    imbalance_ratio: Decimal = DEFAULT_IMBALANCE_RATIO,
    stacked_minimum: int = DEFAULT_STACKED_MINIMUM,
    value_area_percent: Decimal = DEFAULT_VALUE_AREA_PERCENT,
) -> tuple[SessionProfile, ...]:
    """Profiles built only from the given bars (see the API for full-session profiles)."""
    ordered = sorted(bars, key=lambda bar: bar.start)
    profiles: list[SessionProfile] = []
    for start, group in groupby(
        ordered, key=lambda bar: session_start_for(bar.start, session_timezone, session_start_hour)
    ):
        amounts: dict[int, list[Decimal]] = {}
        for bar in group:
            for level in bar.levels:
                amounts.setdefault(level.price_units, [Decimal("0"), Decimal("0")])
                amounts[level.price_units][0] += level.bid
                amounts[level.price_units][1] += level.ask
        profiles.append(
            build_profile(
                start,
                start + timedelta(days=1),
                (PriceLevel(price_units, values[0], values[1]) for price_units, values in sorted(amounts.items())),
                price_step_units=price_step_units,
                imbalance_ratio=imbalance_ratio,
                stacked_minimum=stacked_minimum,
                value_area_percent=value_area_percent,
            )
        )
    return tuple(profiles)
