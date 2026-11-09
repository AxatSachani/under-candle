from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

from app.footprint import PriceLevel
from app.research import ListPriceSource, StrategyRules, run_backtest, signal_outcomes, summarize, wilson_interval
from app.signals import Signal, SignalBar

T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
UNITS = 100_000_000
D = Decimal
TICK = D("0.1")


def ms(seconds: float) -> datetime:
    return T0 + timedelta(milliseconds=round(seconds * 1000))


def bar(index: int, low: str, high: str, open_: str | None = None, close: str | None = None, *, traded: bool = True) -> SignalBar:
    low_d, high_d = D(low), D(high)
    return SignalBar(
        start=T0 + timedelta(minutes=index), seconds=60,
        levels=(PriceLevel(int(low_d * UNITS), D(1), D(1)),) if traded else (),
        open_units=int(D(open_ or low) * UNITS) if traded else None, high_units=int(high_d * UNITS) if traded else None,
        low_units=int(low_d * UNITS) if traded else None, close_units=int(D(close or high) * UNITS) if traded else None,
        volume=D(2), delta=D(0),
    )


def signal(index: int, direction: str = "bullish", kind: str = "absorption", *, mtf: str = "with", provisional: bool = False) -> Signal:
    return Signal(
        kind=kind, direction=direction, time=T0 + timedelta(minutes=index), price_units=100 * UNITS,
        zone_low_units=None, zone_high_units=None, provisional=provisional, summary="",
        mtf={"flow_agreement": mtf},
    )


RULES = StrategyRules(kinds=frozenset({"absorption"}), stop_mode="signal", stop_distance=D("1"), target_r=D("2"), max_hold_bars=5, fee_bps=D("0"))
BARS = [bar(i, "100", "101") for i in range(12)]
END = T0 + timedelta(minutes=12)


def test_long_target_fills_only_when_a_trade_prints_beyond_it() -> None:
    # Signal bar 0 (low 100): known at 60 s. Entry 101 -> stop 99 (1 below the low), risk 2, target 105.
    prices = ListPriceSource([(ms(60), D("101")), (ms(70), D("105")), (ms(80), D("104")), (ms(90), D("105.1"))])
    result = run_backtest(BARS, [signal(0)], RULES, prices, tick=TICK, data_end=END)
    [trade] = result.trades
    assert (trade.entry_price, trade.stop, trade.target, trade.risk) == (D("101"), D("99"), D("105"), D("2"))
    assert (trade.exit_reason, trade.exit_time, trade.exit_price) == ("target", ms(90), D("105"))
    assert trade.r == D("2") and trade.mfe == D("4.1") and trade.mae == D("0")
    touch = run_backtest(BARS, [signal(0)], StrategyRules(**{**RULES.__dict__, "target_fill": "touch"}), prices, tick=TICK, data_end=END)
    assert touch.trades[0].exit_time == ms(70)


def test_stop_wins_when_stop_and_target_print_in_the_same_millisecond() -> None:
    prices = ListPriceSource([(ms(60), D("101")), (ms(75), D("98.5")), (ms(75), D("106"))])
    [trade] = run_backtest(BARS, [signal(0)], RULES, prices, tick=TICK, data_end=END).trades
    assert (trade.exit_reason, trade.exit_price) == ("stop", D("98.5")), "fills at the worst price in that millisecond"


def test_entry_uses_the_worst_price_of_the_first_millisecond_and_time_exit_at_deadline() -> None:
    prices = ListPriceSource([(ms(60), D("100.9")), (ms(60), D("101.2")), (ms(200), D("102")), (ms(360), D("103")), (ms(360), D("102.4"))])
    rules = StrategyRules(**{**RULES.__dict__, "target_r": D("0"), "slippage_ticks": 1, "fee_bps": D("10")})
    [trade] = run_backtest(BARS, [signal(0)], rules, prices, tick=TICK, data_end=END).trades
    assert trade.entry_price == D("101.3"), "highest print in the entry millisecond plus one tick"
    # Deadline = 60 s + 5 bars = 360 s; a long sells at the lowest print there, minus slippage.
    assert (trade.exit_reason, trade.exit_time, trade.exit_price) == ("time", ms(360), D("102.3"))
    assert trade.fees == (D("101.3") + D("102.3")) * D("0.001")
    assert trade.net == D("1.0") - trade.fees
    assert trade.bars_held == 6


def test_short_side_mirrors_the_long_rules() -> None:
    prices = ListPriceSource([(ms(60), D("100")), (ms(90), D("95.9"))])
    # Bearish on bar 0 (high 101): stop 102, entry 100, risk 2, target 96 (filled when a trade prints below).
    [trade] = run_backtest(BARS, [signal(0, "bearish")], RULES, prices, tick=TICK, data_end=END).trades
    assert (trade.side, trade.stop, trade.target, trade.exit_reason, trade.exit_price) == ("short", D("102"), D("96"), "target", D("96"))
    assert trade.r == D("2")


def test_filters_overlap_gaps_and_provisional_signals() -> None:
    prices = ListPriceSource([(ms(60 * i + 1), D("100.5")) for i in range(12)])
    signals = [
        signal(0),  # 1-bar hold: exits by time at 121 s
        signal(2),  # known at 180 s, after that exit: trades
        signal(3, provisional=True),  # forming bar: never traded
        signal(4, mtf="against"),  # filtered out by mtf_filter="not_against"
        signal(6, kind="exhaustion"),  # kind not selected
        signal(7),  # holding window overlaps the gap below
    ]
    rules = StrategyRules(**{**RULES.__dict__, "target_r": D("0"), "mtf_filter": "not_against", "max_hold_bars": 1})
    gap = [(T0 + timedelta(minutes=8, seconds=10), T0 + timedelta(minutes=8, seconds=30))]
    result = run_backtest(BARS, signals, rules, prices, tick=TICK, data_end=END, gaps=gap)
    assert [trade.signal.time for trade in result.trades] == [T0, T0 + timedelta(minutes=2)]
    assert [trade.exit_time for trade in result.trades] == [ms(121), ms(241)]
    assert result.skipped == {"data_gap": 1}
    assert result.considered == 3, "the provisional, filtered and unselected signals are not considered"
    # A 5-bar hold from signal 0 lasts until 361 s, so signal 2 is skipped; signal 7's window runs past the data.
    held = run_backtest(BARS, signals, StrategyRules(**{**rules.__dict__, "max_hold_bars": 5}), prices, tick=TICK, data_end=END)
    assert held.skipped == {"already_in_position": 1, "not_enough_data_after": 1}


def test_entry_beyond_a_signal_stop_is_skipped_not_inverted() -> None:
    prices = ListPriceSource([(ms(60), D("98"))])  # already below the stop at 99
    assert run_backtest(BARS, [signal(0)], RULES, prices, tick=TICK, data_end=END).skipped == {"entry_beyond_stop": 1}


def test_wilson_interval_and_summary_statistics() -> None:
    low, high = wilson_interval(5, 10)
    assert low == pytest.approx(0.2366, abs=1e-4) and high == pytest.approx(0.7634, abs=1e-4)
    assert wilson_interval(0, 0) is None
    prices = ListPriceSource([(ms(60), D("101")), (ms(90), D("105.1")), (ms(420), D("101")), (ms(430), D("98.5"))])
    trades = run_backtest(BARS, [signal(0), signal(6)], RULES, prices, tick=TICK, data_end=END).trades
    summary = summarize(trades)
    assert [trade.exit_reason for trade in trades] == ["target", "stop"]
    assert (summary["trades"], summary["wins"], summary["win_rate"]) == (2, 1, 0.5)
    assert summary["net"] == D("4") + D("-2.5") == summary["gross"] - summary["fees"]
    assert summary["average_risk"] == D("2")
    assert summary["profit_factor"] == D("4") / D("2.5")
    assert summary["max_drawdown"] == D("2.5") and summary["small_sample"] is True
    assert summary["expectancy_r"] == pytest.approx((2 + -1.25) / 2)


def test_signal_outcomes_signed_moves_and_baseline() -> None:
    # Rising market: every bar opens 1 above the previous one.
    bars = [bar(i, str(100 + i), str(101 + i), open_=str(100 + i), close=str(101 + i)) for i in range(10)]
    result = signal_outcomes(bars, [signal(2, "bullish"), signal(4, "bearish")], (1, 3), data_end=T0 + timedelta(minutes=10))
    groups = {(group["kind"], group["direction"]): group for group in result["groups"]}
    bullish = groups[("absorption", "bullish")]["horizons"]["1"]
    # Entry = open of bar 3 (103); 1 bar later close of bar 3 (104): +1, MFE 1, MAE 0.
    assert (bullish["count"], bullish["mean_move"], bullish["hit_rate"], bullish["mean_mfe"], bullish["mean_mae"]) == (1, 1.0, 1.0, 1.0, 0.0)
    bearish = groups[("absorption", "bearish")]["horizons"]["3"]
    assert bearish["mean_move"] == -3.0 and bearish["hit_rate"] == 0.0
    assert result["baseline"]["bullish"]["1"]["hit_rate"] == 1.0
    # The last bar has no following bar, so the 1-bar baseline uses bars 0..8.
    assert result["baseline"]["bullish"]["1"]["count"] == 9


@pytest.mark.parametrize("chunk_seconds", [60, 7, 3600])
def test_chunked_price_source_equals_the_reference_across_chunk_edges(chunk_seconds: int) -> None:
    """The streaming source must answer every question exactly like ListPriceSource,
    including windows that span chunk boundaries and several trades in one millisecond."""
    import random
    from datetime import timedelta as td

    from app.markets import MARKETS
    from app.research_api import EPOCH, ChunkedPriceSource

    rng = random.Random(7)
    base = datetime(2026, 10, 1, 5, 59, tzinfo=timezone.utc)
    trades, ms = [], 0
    for _ in range(4000):
        ms += rng.choice([0, 0, 1, 7, 250, 4000])  # bursts within one millisecond
        trades.append((base + td(milliseconds=ms), Decimal(75000) + Decimal(rng.randint(-300, 300)) / 10))

    class FakeClient:
        def raw_query(self, sql, parameters, fmt):
            import struct

            assert fmt == "RowBinary"
            start, end = parameters["start"], parameters["end"]
            rows = sorted(((t - EPOCH) // td(milliseconds=1), int(p * 100_000_000)) for t, p in trades if start <= t < end)
            return b"".join(struct.pack("<qq", ms, units) for ms, units in rows)

        def close(self):
            pass

    class SmallChunks(ChunkedPriceSource):
        CHUNK_SECONDS = chunk_seconds  # small chunks put many boundaries inside the data

    chunked = SmallChunks(MARKETS[("BINANCE_USDM", "BTCUSDT")], client=FakeClient())
    reference = ListPriceSource(trades)
    end = trades[-1][0]
    for _ in range(300):
        start = base + td(milliseconds=rng.randint(0, ms))
        stop = start + td(milliseconds=rng.randint(0, 200_000))
        assert chunked.first_tick(start, stop) == reference.first_tick(start, stop)
        low, high = Decimal(75000) - rng.randint(0, 30), Decimal(75000) + rng.randint(0, 30)
        assert chunked.first_cross(start, stop, at_or_below=low, at_or_above=high) == reference.first_cross(start, stop, at_or_below=low, at_or_above=high)
        assert chunked.first_cross(start, stop, at_or_above=high) == reference.first_cross(start, stop, at_or_above=high)
        tick = reference.first_tick(start, stop)
        if tick is not None:
            assert chunked.tick_at(tick.time) == reference.tick_at(tick.time)
            assert chunked.extremes(tick.time, min(stop, end)) == reference.extremes(tick.time, min(stop, end))
