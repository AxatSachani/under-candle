"""Deterministic order-flow signals computed from footprint bars (Phase 4).

These are descriptive analytics, not predictions: each signal states a rule that held on
the data, with the evidence. Every rule uses only the signal bar and bars before it (no
look-ahead), so a signal on a closed bar never changes when later bars arrive. Signals on
the bar that is still forming are marked provisional; they can change or disappear.

Prices are in integer 1e-8 units (as in footprint.PriceLevel); quantities stay Decimal.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import datetime
from decimal import Decimal
from statistics import median
from typing import Literal

from .footprint import PriceLevel

Direction = Literal["bullish", "bearish"]
Kind = Literal["absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"]


@dataclass(frozen=True)
class SignalParameters:
    lookback_bars: int = 20  # history for swing highs/lows and the volume baseline
    min_history_bars: int = 5  # traded bars needed in the lookback before signalling
    min_volume_share: Decimal = Decimal("0.5")  # bar volume vs median of lookback bars
    min_rows: int = 3  # price rows a bar needs to be analysed
    # Absorption and exhaustion only count at the end of a move: the bar must reach the
    # lowest low (bullish) / highest high (bearish) of this many previous bars.
    extreme_lookback_bars: int = 10
    # Absorption
    absorption_zone: Decimal = Decimal("0.25")  # share of the bar range at each extreme
    absorption_volume_ratio: Decimal = Decimal("2.5")  # row aggressive volume vs mean row volume
    absorption_dominance: Decimal = Decimal("0.6")  # aggressive side share of the row
    absorption_rejection: Decimal = Decimal("0.4")  # close at least this far from the extreme
    # Exhaustion
    exhaustion_rows: int = 3
    exhaustion_min_rows: int = 5
    exhaustion_extreme_share: Decimal = Decimal("0.1")  # extreme row vs the bar's largest row
    # Delta divergence: the opposing delta must be at least this share of the bar's volume.
    divergence_min_delta_share: Decimal = Decimal("0.1")
    # The same kind and direction is not reported again within this many bars.
    cooldown_bars: int = 3
    # Trapped traders
    trapped_confirm_bars: int = 3
    trapped_zone: Decimal = Decimal("0.5")  # stacked zone must sit in this share of the range


@dataclass(frozen=True)
class SignalBar:
    start: datetime
    seconds: int
    levels: tuple[PriceLevel, ...]  # sorted by price
    open_units: int | None
    high_units: int | None
    low_units: int | None
    close_units: int | None
    volume: Decimal
    delta: Decimal
    session_cvd: Decimal | None = None
    session_start: datetime | None = None
    closed: bool = True

    @property
    def traded(self) -> bool:
        return bool(self.levels) and None not in (self.open_units, self.high_units, self.low_units, self.close_units)


@dataclass(frozen=True)
class Signal:
    kind: Kind
    direction: Direction
    time: datetime  # start of the bar the signal is reported on
    price_units: int  # key level
    zone_low_units: int | None
    zone_high_units: int | None
    provisional: bool
    summary: str
    evidence: dict[str, object] = field(default_factory=dict)
    origin_time: datetime | None = None  # trapped traders: the bar where the trap formed
    mtf: dict[str, object] | None = None


def _fmt(value: Decimal) -> str:
    """Quantity for summaries: no exponent, no trailing zeros."""
    return format(value.normalize(), "f")


def _history(bars: list[SignalBar], index: int, parameters: SignalParameters) -> list[SignalBar]:
    return [bar for bar in bars[max(0, index - parameters.lookback_bars):index] if bar.traded]


def _eligible(bars: list[SignalBar], index: int, parameters: SignalParameters) -> list[SignalBar] | None:
    """Prior traded bars if the bar has enough rows, history and volume to analyse, else None."""
    bar = bars[index]
    if not bar.traded or len(bar.levels) < parameters.min_rows:
        return None
    history = _history(bars, index, parameters)
    if len(history) < parameters.min_history_bars:
        return None
    if bar.volume < Decimal(str(median([item.volume for item in history]))) * parameters.min_volume_share:
        return None
    return history


RATIO = Decimal("0.0001")
PRICE_SCALE = Decimal(100_000_000)


def _at_extreme(bars: list[SignalBar], index: int, direction: Direction, parameters: SignalParameters) -> bool:
    """True if the bar reaches the lowest low (bullish) or highest high (bearish) of the lookback."""
    bar = bars[index]
    prior = [item for item in bars[max(0, index - parameters.extreme_lookback_bars):index] if item.traded]
    if not prior:
        return False
    if direction == "bullish":
        return bar.low_units <= min(item.low_units for item in prior)
    return bar.high_units >= max(item.high_units for item in prior)


def _range_units(bar: SignalBar) -> int:
    return (bar.high_units or 0) - (bar.low_units or 0)


def detect_absorption(bars: list[SignalBar], index: int, parameters: SignalParameters) -> list[Signal]:
    """Heavy aggressive volume at an extreme that failed to move price through it.

    Bullish: in the bottom `absorption_zone` of the bar's range, the row with the most
    aggressive selling has sell volume >= `absorption_volume_ratio` x the bar's mean row
    volume and sellers >= `absorption_dominance` of that row, while the bar closes at least
    `absorption_rejection` of its range above the low, and the bar's low is the lowest of the
    previous `extreme_lookback_bars` bars (a defended low, not a mid-range row). Bearish is the
    mirror at the high.
    """
    if _eligible(bars, index, parameters) is None:
        return []
    bar = bars[index]
    span = _range_units(bar)
    if span <= 0:
        return []
    mean_row = bar.volume / len(bar.levels)
    found: list[Signal] = []
    for direction in ("bullish", "bearish"):
        if not _at_extreme(bars, index, direction, parameters):
            continue
        if direction == "bullish":
            limit = bar.low_units + span * parameters.absorption_zone
            zone = [level for level in bar.levels if level.price_units <= limit] or [bar.levels[0]]
            row = max(zone, key=lambda level: (level.bid, -level.price_units))
            aggressive = row.bid
            rejection = Decimal(bar.close_units - bar.low_units) / span
        else:
            limit = bar.high_units - span * parameters.absorption_zone
            zone = [level for level in bar.levels if level.price_units >= limit] or [bar.levels[-1]]
            row = max(zone, key=lambda level: (level.ask, level.price_units))
            aggressive = row.ask
            rejection = Decimal(bar.high_units - bar.close_units) / span
        if row.volume <= 0:
            continue
        dominance = aggressive / row.volume
        ratio = aggressive / mean_row if mean_row > 0 else Decimal(0)
        if ratio >= parameters.absorption_volume_ratio and dominance >= parameters.absorption_dominance and rejection >= parameters.absorption_rejection:
            side = "selling" if direction == "bullish" else "buying"
            found.append(
                Signal(
                    kind="absorption",
                    direction=direction,
                    time=bar.start,
                    price_units=row.price_units,
                    zone_low_units=row.price_units,
                    zone_high_units=row.price_units,
                    provisional=not bar.closed,
                    summary=f"Aggressive {side} of {_fmt(aggressive)} BTC absorbed near the {'low' if direction == 'bullish' else 'high'}; bar closed {rejection:.0%} of its range away",
                    evidence={
                        "row_aggressive_volume": aggressive,
                        "row_volume": row.volume,
                        "aggressive_share": dominance.quantize(RATIO),
                        "mean_row_volume": mean_row.quantize(Decimal("0.00000001")),
                        "volume_ratio": ratio.quantize(RATIO),
                        "close_rejection": rejection.quantize(RATIO),
                    },
                )
            )
    return found


def detect_exhaustion(bars: list[SignalBar], index: int, parameters: SignalParameters) -> list[Signal]:
    """Aggression fading into the extreme of a bar.

    Bearish (buying exhaustion): the highest row's aggressive buying is <= `exhaustion_extreme_share`
    of the bar's largest buying row, and buying volume is non-increasing over the top
    `exhaustion_rows` rows towards the high (strictly lower at the high than `exhaustion_rows`
    rows below), at the highest high of the previous `extreme_lookback_bars` bars. Bullish is
    the mirror at the low with aggressive selling.
    """
    if _eligible(bars, index, parameters) is None:
        return []
    bar = bars[index]
    if len(bar.levels) < max(parameters.exhaustion_min_rows, parameters.exhaustion_rows):
        return []
    found: list[Signal] = []
    for direction in ("bearish", "bullish"):
        # Exhaustion of buying marks a high (bearish), of selling a low (bullish).
        if not _at_extreme(bars, index, "bearish" if direction == "bearish" else "bullish", parameters):
            continue
        if direction == "bearish":
            values = [level.ask for level in reversed(bar.levels[-parameters.exhaustion_rows:])]  # high first
            extreme = bar.levels[-1]
            peak = max(level.ask for level in bar.levels)
        else:
            values = [level.bid for level in bar.levels[:parameters.exhaustion_rows]]  # low first
            extreme = bar.levels[0]
            peak = max(level.bid for level in bar.levels)
        if peak <= 0:
            continue
        fading = all(values[i] <= values[i + 1] for i in range(len(values) - 1)) and values[0] < values[-1]
        share = values[0] / peak
        if fading and share <= parameters.exhaustion_extreme_share:
            side = "Buying" if direction == "bearish" else "Selling"
            found.append(
                Signal(
                    kind="exhaustion",
                    direction=direction,
                    time=bar.start,
                    price_units=extreme.price_units,
                    zone_low_units=extreme.price_units,
                    zone_high_units=extreme.price_units,
                    provisional=not bar.closed,
                    summary=f"{side} faded into the {'high' if direction == 'bearish' else 'low'}: {_fmt(values[0])} BTC at the extreme vs {_fmt(peak)} BTC at the bar's busiest row",
                    evidence={
                        "extreme_volume": values[0],
                        "peak_row_volume": peak,
                        "extreme_share": share.quantize(RATIO),
                        "approach_volumes": values,
                    },
                )
            )
    return found


def detect_trapped_traders(bars: list[SignalBar], index: int, parameters: SignalParameters) -> list[Signal]:
    """Aggressive traders stacked at an extreme, then price closes through their zone.

    Bearish (trapped buyers): an origin bar within the previous `trapped_confirm_bars` bars has
    a stacked buy imbalance zone in the upper `trapped_zone` of its range, and this bar is the
    first since then to close below the zone's lowest price. Bullish (trapped sellers) is the
    mirror with a stacked sell zone in the lower part and a close above it. Reported on the
    confirming bar, with the origin bar's time.
    """
    bar = bars[index]
    if not bar.traded or bar.close_units is None:
        return []
    found: list[Signal] = []
    for offset in range(1, parameters.trapped_confirm_bars + 1):
        origin_index = index - offset
        if origin_index < 0:
            break
        origin = bars[origin_index]
        if not origin.traded or _eligible(bars, origin_index, parameters) is None:
            continue
        span = _range_units(origin)
        if span <= 0:
            continue
        for direction in ("bearish", "bullish"):
            flag = "buy_stacked" if direction == "bearish" else "sell_stacked"
            rows = [level for level in origin.levels if getattr(level, flag)]
            if not rows:
                continue
            zone_low, zone_high = rows[0].price_units, rows[-1].price_units
            if direction == "bearish":
                in_place = zone_low >= origin.low_units + span * (1 - parameters.trapped_zone)
            else:
                in_place = zone_high <= origin.low_units + span * parameters.trapped_zone

            def broke(candidate: SignalBar, direction: str = direction, low: int = zone_low, high: int = zone_high) -> bool:
                return candidate.close_units < low if direction == "bearish" else candidate.close_units > high

            if not in_place or not broke(bar):
                continue
            # Only the first bar to close through the zone confirms the trap.
            if any(bars[i].traded and broke(bars[i]) for i in range(origin_index + 1, index)):
                continue
            trapped = "buyers" if direction == "bearish" else "sellers"
            aggressive = sum((level.ask if direction == "bearish" else level.bid) for level in rows)
            found.append(
                Signal(
                    kind="trapped_traders",
                    direction=direction,
                    time=bar.start,
                    price_units=zone_low if direction == "bearish" else zone_high,
                    zone_low_units=zone_low,
                    zone_high_units=zone_high,
                    provisional=not bar.closed,
                    origin_time=origin.start,
                    summary=f"Trapped {trapped}: stacked {'buying' if direction == 'bearish' else 'selling'} of {_fmt(aggressive)} BTC at the {'high' if direction == 'bearish' else 'low'} {offset} bar{'s' if offset > 1 else ''} earlier, then price closed through it",
                    evidence={
                        "stacked_rows": len(rows),
                        "stacked_aggressive_volume": aggressive,
                        "bars_to_confirm": offset,
                    },
                )
            )
    return found


def _swing(history: list[SignalBar]) -> tuple[SignalBar, SignalBar]:
    """Bars holding the highest high and the lowest low (earliest on ties)."""
    high_bar = max(history, key=lambda item: (item.high_units, -item.start.timestamp()))
    low_bar = min(history, key=lambda item: (item.low_units, item.start.timestamp()))
    return high_bar, low_bar


def detect_liquidity_sweep(bars: list[SignalBar], index: int, parameters: SignalParameters) -> list[Signal]:
    """Price runs beyond the lookback's swing extreme, then closes back inside.

    Bearish (sweep of highs): the bar's high exceeds the highest high of the previous
    `lookback_bars` bars and the bar closes below that prior high. Bullish is the mirror.
    """
    history = _eligible(bars, index, parameters)
    if history is None:
        return []
    bar = bars[index]
    high_bar, low_bar = _swing(history)
    found: list[Signal] = []
    if bar.high_units > high_bar.high_units and bar.close_units < high_bar.high_units:
        beyond = sum((level.volume for level in bar.levels if level.price_units > high_bar.high_units), Decimal(0))
        found.append(
            Signal(
                kind="liquidity_sweep", direction="bearish", time=bar.start, price_units=high_bar.high_units,
                zone_low_units=high_bar.high_units, zone_high_units=bar.high_units, provisional=not bar.closed,
                summary=f"Swept the {len(history)}-bar high and closed back below it",
                evidence={"swept_level_time": high_bar.start.isoformat(), "overshoot": (Decimal(bar.high_units - high_bar.high_units) / PRICE_SCALE).normalize(), "volume_beyond_level": beyond},
            )
        )
    if bar.low_units < low_bar.low_units and bar.close_units > low_bar.low_units:
        beyond = sum((level.volume for level in bar.levels if level.price_units < low_bar.low_units), Decimal(0))
        found.append(
            Signal(
                kind="liquidity_sweep", direction="bullish", time=bar.start, price_units=low_bar.low_units,
                zone_low_units=bar.low_units, zone_high_units=low_bar.low_units, provisional=not bar.closed,
                summary=f"Swept the {len(history)}-bar low and closed back above it",
                evidence={"swept_level_time": low_bar.start.isoformat(), "overshoot": (Decimal(low_bar.low_units - bar.low_units) / PRICE_SCALE).normalize(), "volume_beyond_level": beyond},
            )
        )
    return found


def detect_delta_divergence(bars: list[SignalBar], index: int, parameters: SignalParameters) -> list[Signal]:
    """New extreme made against the order flow.

    Bearish: the bar makes a high above the previous `lookback_bars` bars' highest high but its
    delta is negative by at least `divergence_min_delta_share` of the bar's volume. Evidence also says whether session CVD at this bar is below the CVD at
    the prior high (same session only). Bullish is the mirror at a new low with positive delta.
    """
    history = _eligible(bars, index, parameters)
    if history is None:
        return []
    bar = bars[index]
    high_bar, low_bar = _swing(history)
    found: list[Signal] = []
    threshold = bar.volume * parameters.divergence_min_delta_share
    for direction, reference, made, against in (
        ("bearish", high_bar, bar.high_units > high_bar.high_units, bar.delta <= -threshold and bar.delta < 0),
        ("bullish", low_bar, bar.low_units < low_bar.low_units, bar.delta >= threshold and bar.delta > 0),
    ):
        if not (made and against):
            continue
        cvd_confirms = None
        if bar.session_cvd is not None and reference.session_cvd is not None and bar.session_start == reference.session_start:
            cvd_confirms = bar.session_cvd < reference.session_cvd if direction == "bearish" else bar.session_cvd > reference.session_cvd
        found.append(
            Signal(
                kind="delta_divergence", direction=direction, time=bar.start,
                price_units=bar.high_units if direction == "bearish" else bar.low_units,
                zone_low_units=None, zone_high_units=None, provisional=not bar.closed,
                summary=(
                    f"New {len(history)}-bar {'high' if direction == 'bearish' else 'low'} with {'negative' if direction == 'bearish' else 'positive'} delta {_fmt(bar.delta)} BTC"
                    + ("; session CVD also diverges" if cvd_confirms else "")
                ),
                evidence={
                    "bar_delta": bar.delta,
                    "delta_share_of_volume": (abs(bar.delta) / bar.volume).quantize(RATIO) if bar.volume else None,
                    "reference_time": reference.start.isoformat(),
                    "cvd_divergence": cvd_confirms,
                },
            )
        )
    return found


DETECTORS = (detect_absorption, detect_exhaustion, detect_trapped_traders, detect_liquidity_sweep, detect_delta_divergence)

# Higher timeframe used for confirmation of each interval (seconds).
HIGHER_TIMEFRAME = {60: 300, 180: 900, 300: 900, 900: 3600, 1800: 3600}


def higher_timeframe_context(bars: list[SignalBar], index: int, higher_seconds: int) -> dict[str, object]:
    """Order flow of the higher timeframe around a signal, excluding the signal bar itself.

    The signal bar is left out so a signal defined by its own delta (e.g. divergence) cannot
    "confirm itself". `previous_delta` is the last completed higher bar (None unless all of
    its bars are loaded); `delta_before_signal` sums this timeframe's bars from the start of
    the enclosing higher bar up to, not including, the signal bar. No future bars are used.
    """
    bar = bars[index]
    bucket = int(bar.start.timestamp()) // higher_seconds * higher_seconds
    previous_bucket = bucket - higher_seconds
    before = Decimal(0)
    previous = Decimal(0)
    previous_count = 0
    # Bars are in time order: walk back from the signal bar and stop once past the previous
    # higher bar (only those two higher bars matter).
    for item in reversed(bars[:index]):
        item_bucket = int(item.start.timestamp()) // higher_seconds * higher_seconds
        if item_bucket == bucket:
            before += item.delta
        elif item_bucket == previous_bucket:
            previous += item.delta
            previous_count += 1
        elif item_bucket < previous_bucket:
            break
    complete = previous_count == higher_seconds // bar.seconds
    return {
        "higher_seconds": higher_seconds,
        "higher_bar_start": datetime.fromtimestamp(bucket, bar.start.tzinfo).isoformat(),
        "previous_delta": previous if complete else None,
        "delta_before_signal": before,
    }


def _agreement(direction: Direction, value: Decimal | None) -> str:
    if value is None:
        return "unknown"
    if value == 0:
        return "neutral"
    return "with" if (value > 0) == (direction == "bullish") else "against"


def detect_signals(bars: list[SignalBar], parameters: SignalParameters | None = None) -> list[Signal]:
    """All signals for `bars` (oldest first), each annotated with higher-timeframe context.

    A kind/direction already reported within the previous `cooldown_bars` bars is not
    repeated (one grinding move gives one signal). This only looks at earlier signals.
    """
    parameters = parameters or SignalParameters()
    signals: list[Signal] = []
    last_reported: dict[tuple[str, str], int] = {}
    for index in range(len(bars)):
        for detector in DETECTORS:
            for signal in detector(bars, index, parameters):
                key = (signal.kind, signal.direction)
                if key in last_reported and index - last_reported[key] <= parameters.cooldown_bars:
                    continue
                last_reported[key] = index
                higher = HIGHER_TIMEFRAME.get(bars[index].seconds)
                mtf = None
                if higher:
                    context = higher_timeframe_context(bars, index, higher)
                    mtf = {
                        **context,
                        # Primary: the last completed higher bar. Secondary: the current one so far.
                        "flow_agreement": _agreement(signal.direction, context["previous_delta"]),
                        "current_agreement": _agreement(signal.direction, context["delta_before_signal"]),
                    }
                signals.append(replace(signal, mtf=mtf))
    return signals
