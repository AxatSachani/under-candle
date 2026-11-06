"""Phase 5 research: what happened after order-flow signals, and a rule-based backtest.

Research on stored history only; nothing here places, sizes or recommends orders. Results
describe the past sample and say how large (and therefore how uncertain) it is.

No look-ahead: signals come from detect_signals on closed bars (each uses only its bar and
earlier ones), and a position is entered at the first trade at or after the signal bar's
close, which is the earliest moment the signal is known.

Trades sharing a millisecond have no documented order, so wherever that order would
decide an outcome the result is the worse one for the position: entries and market exits
fill at the worst price printed in that millisecond, and when the stop and the target are
both reached in the same millisecond the stop is taken.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal
from statistics import median
from typing import Literal, Protocol

from .footprint import units_to_price
from .signals import Signal, SignalBar

Side = Literal["long", "short"]
ExitReason = Literal["stop", "target", "time"]


@dataclass(frozen=True)
class Tick:
    """All trades printed in one millisecond: their lowest and highest price."""

    time: datetime
    low: Decimal
    high: Decimal


class PriceSource(Protocol):
    """Trade prices at millisecond resolution (ClickHouse in the API, a list in tests)."""

    def first_tick(self, start: datetime, end: datetime) -> Tick | None:
        """The first millisecond with trades in [start, end)."""

    def first_cross(
        self, start: datetime, end: datetime, *, at_or_below: Decimal | None, at_or_above: Decimal | None
    ) -> tuple[datetime | None, datetime | None]:
        """First trade time in [start, end) at or below one price, and at or above another."""

    def tick_at(self, time: datetime) -> Tick:
        """The trades printed in exactly that millisecond (which must have some)."""

    def extremes(self, start: datetime, end: datetime) -> tuple[Decimal, Decimal]:
        """(lowest, highest) trade price in [start, end] (both inclusive)."""


class ListPriceSource:
    """Reference PriceSource over an in-memory list of (time, price) trades."""

    def __init__(self, trades: list[tuple[datetime, Decimal]]):
        self.trades = sorted(trades)

    def first_tick(self, start: datetime, end: datetime) -> Tick | None:
        times = [time for time, _ in self.trades if start <= time < end]
        return self.tick_at(times[0]) if times else None

    def first_cross(self, start, end, *, at_or_below=None, at_or_above=None):
        window = [(time, price) for time, price in self.trades if start <= time < end]
        below = next((time for time, price in window if at_or_below is not None and price <= at_or_below), None)
        above = next((time for time, price in window if at_or_above is not None and price >= at_or_above), None)
        return below, above

    def tick_at(self, time: datetime) -> Tick:
        prices = [price for when, price in self.trades if when == time]
        return Tick(time, min(prices), max(prices))

    def extremes(self, start, end):
        prices = [price for time, price in self.trades if start <= time <= end]
        return min(prices), max(prices)


@dataclass(frozen=True)
class StrategyRules:
    kinds: frozenset[str]
    sides: frozenset[Side] = frozenset({"long", "short"})
    # "any": every signal; "with": only when the previous higher-timeframe bar's delta agreed;
    # "not_against": skip signals whose higher-timeframe flow disagreed.
    mtf_filter: Literal["any", "with", "not_against"] = "any"
    # "fixed": stop `stop_distance` from entry. "signal": stop `stop_distance` beyond the
    # signal bar's low (long) or high (short).
    stop_mode: Literal["fixed", "signal"] = "signal"
    stop_distance: Decimal = Decimal("10")
    target_r: Decimal = Decimal("2")  # take profit at this multiple of the entry-to-stop risk; 0 = none
    # "through": the target fills only when a trade prints beyond it (queue position unknown).
    target_fill: Literal["through", "touch"] = "through"
    max_hold_bars: int = 10
    fee_bps: Decimal = Decimal("5")  # per side, on notional
    slippage_ticks: int = 0  # adverse, on entry and on stop/time (market) exits


@dataclass(frozen=True)
class BacktestTrade:
    signal: Signal
    side: Side
    entry_time: datetime
    entry_price: Decimal
    stop: Decimal
    target: Decimal | None
    exit_time: datetime
    exit_price: Decimal
    exit_reason: ExitReason
    risk: Decimal  # entry-to-stop distance, $ per 1 BTC
    gross: Decimal  # $ per 1 BTC
    fees: Decimal
    net: Decimal
    r: Decimal  # net / risk
    mfe: Decimal  # most favourable move while open, $
    mae: Decimal  # most adverse move while open, $
    bars_held: int


@dataclass
class BacktestResult:
    trades: list[BacktestTrade]
    considered: int = 0
    skipped: dict[str, int] = field(default_factory=dict)

    def skip(self, reason: str) -> None:
        self.skipped[reason] = self.skipped.get(reason, 0) + 1


def _overlaps(gaps: list[tuple[datetime, datetime]], start: datetime, end: datetime) -> bool:
    return any(gap_start < end and gap_end > start for gap_start, gap_end in gaps)


def _price(units: int | None) -> Decimal | None:
    return units_to_price(units) if units is not None else None


def _side_allowed(signal: Signal, rules: StrategyRules) -> Side | None:
    side: Side = "long" if signal.direction == "bullish" else "short"
    if signal.kind not in rules.kinds or side not in rules.sides:
        return None
    agreement = (signal.mtf or {}).get("flow_agreement", "unknown")
    if rules.mtf_filter == "with" and agreement != "with":
        return None
    if rules.mtf_filter == "not_against" and agreement == "against":
        return None
    return side


def run_backtest(
    bars: list[SignalBar],
    signals: list[Signal],
    rules: StrategyRules,
    prices: PriceSource,
    *,
    tick: Decimal,
    data_end: datetime,
    gaps: list[tuple[datetime, datetime]] = (),
) -> BacktestResult:
    """One position at a time, entered on qualifying closed-bar signals in time order."""
    by_start = {bar.start: bar for bar in bars}
    slip = tick * rules.slippage_ticks
    fee_rate = rules.fee_bps / Decimal(10_000)
    result = BacktestResult(trades=[])
    free_at: datetime | None = None
    for signal in sorted(signals, key=lambda item: (item.time, item.kind, item.direction)):
        if signal.provisional:
            continue
        side = _side_allowed(signal, rules)
        if side is None:
            continue
        result.considered += 1
        bar = by_start.get(signal.time)
        if bar is None or not bar.traded:
            result.skip("signal_bar_missing")
            continue
        seconds = timedelta(seconds=bar.seconds)
        known_at = signal.time + seconds
        deadline = known_at + seconds * rules.max_hold_bars
        if free_at is not None and known_at < free_at:
            result.skip("already_in_position")
            continue
        if deadline > data_end:
            result.skip("not_enough_data_after")
            continue
        if _overlaps(gaps, signal.time, deadline):
            result.skip("data_gap")
            continue
        entry = prices.first_tick(known_at, known_at + seconds)
        if entry is None:
            result.skip("no_trade_after_signal")
            continue
        direction = 1 if side == "long" else -1
        entry_price = (entry.high + slip) if side == "long" else (entry.low - slip)
        if rules.stop_mode == "fixed":
            stop = entry_price - direction * rules.stop_distance
        else:
            extreme = _price(bar.low_units) if side == "long" else _price(bar.high_units)
            stop = extreme - direction * rules.stop_distance
        risk = (entry_price - stop) * direction
        if risk <= 0:
            result.skip("entry_beyond_stop")
            continue
        target = None
        if rules.target_r > 0:
            raw_target = entry_price + direction * rules.target_r * risk
            # A limit price sits on the tick grid; round away from entry (never easier to reach).
            target = (raw_target / tick).to_integral_value(ROUND_CEILING if side == "long" else ROUND_FLOOR) * tick
        trigger = None if target is None else (target + tick * direction if rules.target_fill == "through" else target)
        if side == "long":
            stop_time, target_time = prices.first_cross(entry.time, deadline, at_or_below=stop, at_or_above=trigger)
        else:
            target_time, stop_time = prices.first_cross(entry.time, deadline, at_or_below=trigger, at_or_above=stop)

        reason: ExitReason
        if stop_time is not None and (target_time is None or stop_time <= target_time):
            hit = prices.tick_at(stop_time)
            exit_time, reason = stop_time, "stop"
            exit_price = (hit.low - slip) if side == "long" else (hit.high + slip)
        elif target_time is not None:
            exit_time, exit_price, reason = target_time, target, "target"
        else:
            closing = prices.first_tick(deadline, min(data_end, deadline + seconds))
            if closing is None:
                result.skip("not_enough_data_after")
                continue
            exit_time, reason = closing.time, "time"
            exit_price = (closing.low - slip) if side == "long" else (closing.high + slip)

        low, high = prices.extremes(entry.time, exit_time)
        gross = (exit_price - entry_price) * direction
        fees = (entry_price + exit_price) * fee_rate
        net = gross - fees
        result.trades.append(
            BacktestTrade(
                signal=signal, side=side, entry_time=entry.time, entry_price=entry_price, stop=stop, target=target,
                exit_time=exit_time, exit_price=exit_price, exit_reason=reason, risk=risk,
                gross=gross, fees=fees, net=net, r=net / risk,
                mfe=max(Decimal(0), (high - entry_price) if side == "long" else (entry_price - low)),
                mae=max(Decimal(0), (entry_price - low) if side == "long" else (high - entry_price)),
                bars_held=int((exit_time - known_at) / seconds) + 1,
            )
        )
        free_at = exit_time
    return result


# -- statistics ---------------------------------------------------------------------------


def wilson_interval(successes: int, total: int, z: float = 1.96) -> tuple[float, float] | None:
    """95% Wilson score interval for a proportion; None for an empty sample."""
    if total == 0:
        return None
    p = successes / total
    denominator = 1 + z * z / total
    centre = (p + z * z / (2 * total)) / denominator
    half = z * math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / denominator
    return max(0.0, centre - half), min(1.0, centre + half)


def mean_interval(values: list[float], z: float = 1.96) -> tuple[float, float] | None:
    """Mean ± z standard errors (normal approximation); None below 2 values."""
    if len(values) < 2:
        return None
    mean = sum(values) / len(values)
    variance = sum((value - mean) ** 2 for value in values) / (len(values) - 1)
    error = math.sqrt(variance / len(values))
    return mean - z * error, mean + z * error


MIN_SAMPLE = 30


def summarize(trades: list[BacktestTrade]) -> dict[str, object]:
    """Performance statistics for a list of trades (P&L in $ per 1 BTC)."""
    count = len(trades)
    wins = [trade for trade in trades if trade.net > 0]
    losses = [trade for trade in trades if trade.net <= 0]
    gross_win = sum((trade.net for trade in wins), Decimal(0))
    gross_loss = -sum((trade.net for trade in losses), Decimal(0))
    r_values = [float(trade.r) for trade in trades]
    equity = peak = Decimal(0)
    drawdown = Decimal(0)
    equity_r = peak_r = drawdown_r = 0.0
    streak = longest = 0
    for trade in trades:
        equity += trade.net
        peak = max(peak, equity)
        drawdown = max(drawdown, peak - equity)
        equity_r += float(trade.r)
        peak_r = max(peak_r, equity_r)
        drawdown_r = max(drawdown_r, peak_r - equity_r)
        streak = streak + 1 if trade.net <= 0 else 0
        longest = max(longest, streak)
    reasons: dict[str, int] = {}
    for trade in trades:
        reasons[trade.exit_reason] = reasons.get(trade.exit_reason, 0) + 1
    return {
        "trades": count,
        "wins": len(wins),
        "losses": len(losses),
        "win_rate": len(wins) / count if count else None,
        "win_rate_95": wilson_interval(len(wins), count),
        "gross": sum((trade.gross for trade in trades), Decimal(0)),
        "fees": sum((trade.fees for trade in trades), Decimal(0)),
        "net": sum((trade.net for trade in trades), Decimal(0)),
        "average_risk": (sum((trade.risk for trade in trades), Decimal(0)) / count) if count else None,
        "average_net": (sum((trade.net for trade in trades), Decimal(0)) / count) if count else None,
        "average_win": (gross_win / len(wins)) if wins else None,
        "average_loss": (-gross_loss / len(losses)) if losses else None,
        "profit_factor": (gross_win / gross_loss) if gross_loss > 0 else None,
        "expectancy_r": (sum(r_values) / count) if count else None,
        "expectancy_r_95": mean_interval(r_values),
        "max_drawdown": drawdown,
        "max_drawdown_r": drawdown_r,
        "longest_losing_streak": longest,
        "average_bars_held": (sum(trade.bars_held for trade in trades) / count) if count else None,
        "exit_reasons": reasons,
        "small_sample": count < MIN_SAMPLE,
    }


def breakdown(trades: list[BacktestTrade]) -> dict[str, list[dict[str, object]]]:
    """Summary per signal kind, side and higher-timeframe agreement."""
    groups = {
        "kind": lambda trade: trade.signal.kind,
        "side": lambda trade: trade.side,
        "mtf": lambda trade: (trade.signal.mtf or {}).get("flow_agreement", "unknown"),
    }
    result: dict[str, list[dict[str, object]]] = {}
    for name, key in groups.items():
        buckets: dict[str, list[BacktestTrade]] = {}
        for trade in trades:
            buckets.setdefault(key(trade), []).append(trade)
        result[name] = [
            {"group": group, **{k: v for k, v in summarize(items).items() if k in ("trades", "win_rate", "win_rate_95", "net", "expectancy_r", "profit_factor", "small_sample")}}
            for group, items in sorted(buckets.items())
        ]
    return result


# -- signal outcomes (event study) --------------------------------------------------------


def signal_outcomes(
    bars: list[SignalBar],
    signals: list[Signal],
    horizons: tuple[int, ...],
    *,
    data_end: datetime,
    gaps: list[tuple[datetime, datetime]] = (),
) -> dict[str, object]:
    """Signed price move after each closed signal, `h` bars later, against a baseline.

    Entry is the open of the bar after the signal bar (its first trade: the earliest the
    signal is known). The move at horizon h is that bar's close h-1 bars later minus the
    entry, signed by direction (positive = moved the signal's way). MFE/MAE use the bars'
    highs and lows. The baseline applies the same measurement from every bar's close, so a
    signal's hit rate can be compared with how often price simply rose (or fell).
    """
    index_of = {bar.start: index for index, bar in enumerate(bars)}

    def window_ok(index: int, horizon: int) -> bool:
        last = index + horizon
        if last >= len(bars):
            return False
        end = bars[last].start + timedelta(seconds=bars[last].seconds)
        return end <= data_end and all(bars[i].traded for i in range(index + 1, last + 1)) and not _overlaps(gaps, bars[index].start, end)

    def move(index: int, horizon: int, direction: int) -> tuple[Decimal, Decimal, Decimal]:
        entry = _price(bars[index + 1].open_units)
        later = bars[index + 1:index + horizon + 1]
        close = _price(later[-1].close_units)
        high = max(_price(bar.high_units) for bar in later)
        low = min(_price(bar.low_units) for bar in later)
        favourable = (high - entry) if direction > 0 else (entry - low)
        adverse = (entry - low) if direction > 0 else (high - entry)
        return (close - entry) * direction, favourable, adverse

    def describe(samples: list[tuple[Decimal, Decimal, Decimal]], entries: list[Decimal]) -> dict[str, object]:
        moves = [float(item[0]) for item in samples]
        hits = sum(1 for value in moves if value > 0)
        count = len(moves)
        return {
            "count": count,
            "hit_rate": hits / count if count else None,
            "hit_rate_95": wilson_interval(hits, count),
            "mean_move": sum(moves) / count if count else None,
            "mean_move_95": mean_interval(moves),
            "median_move": median(moves) if moves else None,
            "mean_move_bps": (sum(float(item[0] / entry) for item, entry in zip(samples, entries)) / count * 10_000) if count else None,
            "mean_mfe": sum(float(item[1]) for item in samples) / count if count else None,
            "mean_mae": sum(float(item[2]) for item in samples) / count if count else None,
            "small_sample": count < MIN_SAMPLE,
        }

    closed = [signal for signal in signals if not signal.provisional and signal.time in index_of]
    groups: dict[tuple[str, str], list[Signal]] = {}
    for signal in closed:
        groups.setdefault((signal.kind, signal.direction), []).append(signal)
        groups.setdefault(("all", signal.direction), []).append(signal)

    results = []
    for (kind, direction), items in sorted(groups.items()):
        sign = 1 if direction == "bullish" else -1
        per_horizon = {}
        for horizon in horizons:
            usable = [index_of[signal.time] for signal in items if window_ok(index_of[signal.time], horizon)]
            per_horizon[str(horizon)] = describe(
                [move(index, horizon, sign) for index in usable], [_price(bars[index + 1].open_units) for index in usable]
            )
        results.append({"kind": kind, "direction": direction, "signals": len(items), "horizons": per_horizon})

    baseline = {}
    for direction, sign in (("bullish", 1), ("bearish", -1)):
        per_horizon = {}
        for horizon in horizons:
            usable = [index for index, bar in enumerate(bars) if bar.traded and window_ok(index, horizon)]
            per_horizon[str(horizon)] = describe(
                [move(index, horizon, sign) for index in usable], [_price(bars[index + 1].open_units) for index in usable]
            )
        baseline[direction] = per_horizon
    return {"groups": results, "baseline": baseline}
