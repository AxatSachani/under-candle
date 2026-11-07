import random
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from app.footprint import PriceLevel, build_bar
from app.signals import (
    SignalBar,
    SignalParameters,
    detect_absorption,
    detect_delta_divergence,
    detect_exhaustion,
    detect_liquidity_sweep,
    detect_signals,
    detect_trapped_traders,
    higher_timeframe_context,
)

T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
STEP = 100_000_000  # $1 rows in 1e-8 units
D = Decimal


def bar(index: int, rows: list[tuple[int, str, str]], *, open_: int, close: int, seconds: int = 60, flags: dict | None = None, cvd: str | None = None, closed: bool = True) -> SignalBar:
    """rows: (price in dollars, bid, ask). OHLC in dollars; high/low from the rows."""
    flags = flags or {}
    levels = tuple(
        PriceLevel(price * STEP, D(bid), D(ask), **flags.get(price, {}))
        for price, bid, ask in sorted(rows)
    )
    volume = sum((level.volume for level in levels), D(0))
    delta = sum((level.delta for level in levels), D(0))
    return SignalBar(
        start=T0 + timedelta(seconds=seconds * index), seconds=seconds, levels=levels,
        open_units=open_ * STEP, high_units=levels[-1].price_units, low_units=levels[0].price_units,
        close_units=close * STEP, volume=volume, delta=delta,
        session_cvd=D(cvd) if cvd is not None else None, session_start=T0, closed=closed,
    )


def quiet(index: int, low: int = 100, high: int = 104) -> SignalBar:
    """An unremarkable bar: 1 BTC each side on every row."""
    return bar(index, [(price, "1", "1") for price in range(low, high + 1)], open_=low + 1, close=high - 1)


def history(count: int = 6) -> list[SignalBar]:
    return [quiet(index) for index in range(count)]


def test_bullish_absorption_heavy_selling_at_low_with_close_near_high() -> None:
    bars = history() + [bar(6, [(100, "30", "2"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=102, close=104)]
    [signal] = [s for s in detect_absorption(bars, 6, SignalParameters()) if s.direction == "bullish"]
    assert signal.price_units == 100 * STEP
    assert signal.evidence["row_aggressive_volume"] == D(30)
    assert not signal.provisional


def test_no_absorption_when_price_closes_at_the_low() -> None:
    bars = history() + [bar(6, [(100, "30", "2"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=104, close=100)]
    assert [s for s in detect_absorption(bars, 6, SignalParameters()) if s.direction == "bullish"] == []


def test_no_signals_without_enough_history_or_on_thin_bars() -> None:
    heavy = bar(2, [(100, "30", "2"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=102, close=104)
    assert detect_absorption([quiet(0), quiet(1), heavy], 2, SignalParameters()) == []
    thin = bar(6, [(100, "0.5", "0"), (101, "0", "0.01"), (102, "0", "0.01")], open_=101, close=102)
    assert detect_absorption(history() + [thin], 6, SignalParameters()) == []


def test_bearish_exhaustion_buying_fades_into_the_high() -> None:
    rows = [(100, "1", "1"), (101, "1", "6"), (102, "1", "10"), (103, "1", "4"), (104, "1", "2"), (105, "1", "0.5")]
    bars = history() + [bar(6, rows, open_=100, close=104)]
    [signal] = [s for s in detect_exhaustion(bars, 6, SignalParameters()) if s.direction == "bearish"]
    assert signal.price_units == 105 * STEP
    assert signal.evidence["approach_volumes"] == [D("0.5"), D(2), D(4)]


def test_no_exhaustion_when_buying_rises_into_the_high() -> None:
    rows = [(100, "1", "1"), (101, "1", "2"), (102, "1", "3"), (103, "1", "4"), (104, "1", "5"), (105, "1", "0.4")]
    bars = history() + [bar(6, rows, open_=100, close=104)]
    # 0.4 <= 10% of 5 fails anyway; make the extreme tiny but the approach rising.
    rows[-1] = (105, "1", "0.1")
    rows[-2] = (104, "1", "0.05")
    bars = history() + [bar(6, rows, open_=100, close=104)]
    assert [s for s in detect_exhaustion(bars, 6, SignalParameters()) if s.direction == "bearish"] == []


def test_trapped_buyers_confirmed_on_first_close_below_stacked_zone() -> None:
    stacked = {price: {"buy_imbalance": True, "buy_stacked": True} for price in (108, 109, 110)}
    origin = bar(6, [(price, "1", "5" if price >= 108 else "1") for price in range(100, 111)], open_=101, close=110, flags=stacked)
    hold = quiet(7, 104, 110)  # closes 109: above the zone low, not yet trapped
    breaks = bar(8, [(price, "2", "1") for price in range(101, 108)], open_=107, close=102)
    after = bar(9, [(price, "2", "1") for price in range(100, 106)], open_=105, close=100)
    bars = history() + [origin, hold, breaks, after]
    assert detect_trapped_traders(bars, 7, SignalParameters()) == []
    [signal] = detect_trapped_traders(bars, 8, SignalParameters())
    assert (signal.direction, signal.origin_time, signal.zone_low_units) == ("bearish", origin.start, 108 * STEP)
    assert detect_trapped_traders(bars, 9, SignalParameters()) == [], "only the first close through the zone confirms"


def test_liquidity_sweep_of_highs_closes_back_below() -> None:
    sweep = bar(6, [(price, "1", "1") for price in range(101, 108)], open_=103, close=103)
    [signal] = detect_liquidity_sweep(history() + [sweep], 6, SignalParameters())
    assert (signal.direction, signal.price_units, signal.zone_high_units) == ("bearish", 104 * STEP, 107 * STEP)
    breakout = bar(6, [(price, "1", "1") for price in range(101, 108)], open_=103, close=107)
    assert detect_liquidity_sweep(history() + [breakout], 6, SignalParameters()) == []


def test_bearish_delta_divergence_new_high_on_negative_delta_with_cvd_check() -> None:
    bars = [bar(i, [(price, "1", "1") for price in range(100, 105)], open_=101, close=103, cvd="10") for i in range(6)]
    bars[3] = bar(3, [(price, "1", "1") for price in range(100, 106)], open_=101, close=104, cvd="12")  # prior high 105
    divergence = bar(6, [(price, "3", "1") for price in range(102, 108)], open_=103, close=106, cvd="5")
    [signal] = detect_delta_divergence(bars + [divergence], 6, SignalParameters())
    assert signal.direction == "bearish" and signal.evidence["bar_delta"] == D(-12)
    assert signal.evidence["cvd_divergence"] is True
    confirming = bar(6, [(price, "1", "3") for price in range(102, 108)], open_=103, close=106, cvd="20")
    assert detect_delta_divergence(bars + [confirming], 6, SignalParameters()) == []


def test_higher_timeframe_context_uses_only_bars_up_to_the_signal() -> None:
    # 1m bars, 5m higher timeframe: bars 0-4 are a complete previous bucket.
    bars = [bar(i, [(100, "1", "3")], open_=100, close=100) for i in range(5)]  # delta +2 each
    bars += [bar(5, [(100, "4", "1")], open_=100, close=100), bar(6, [(100, "1", "9")], open_=100, close=100)]
    context = higher_timeframe_context(bars, 6, 300)
    assert context["delta_before_signal"] == D(-3), "only bar 5: the signal bar 6 and later bars are excluded"
    assert context["previous_delta"] == D(10)
    assert higher_timeframe_context(bars, 5, 300)["delta_before_signal"] == D(0)
    partial = higher_timeframe_context(bars[2:], 3, 300)
    assert partial["previous_delta"] is None, "an incomplete previous bucket is unknown, not guessed"


def test_open_bar_signals_are_provisional() -> None:
    bars = history() + [bar(6, [(100, "30", "2"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=102, close=104, closed=False)]
    assert all(signal.provisional for signal in detect_absorption(bars, 6, SignalParameters()))


def test_signals_on_closed_bars_never_change_when_later_bars_arrive() -> None:
    """No look-ahead: detecting on a prefix gives the same signals as on the full series."""
    generator = random.Random(7)
    bars: list[SignalBar] = []
    price = 100
    for index in range(120):
        low = price + generator.randint(-3, 1)
        high = low + generator.randint(2, 7)
        rows = []
        for row in range(low, high + 1):
            bid = D(generator.choice(["0", "0.2", "1", "2", "5", "12"]))
            ask = D(generator.choice(["0", "0.2", "1", "2", "5", "12"]))
            rows.append((row, str(bid), str(ask)))
        built = build_bar(T0 + timedelta(minutes=index), [PriceLevel(r * STEP, D(b), D(a)) for r, b, a in rows], price_step_units=STEP)
        open_, close = generator.randint(low, high), generator.randint(low, high)
        bars.append(SignalBar(
            start=built.start, seconds=60, levels=built.levels, open_units=open_ * STEP, high_units=high * STEP,
            low_units=low * STEP, close_units=close * STEP, volume=built.volume, delta=built.delta,
        ))
        price = close
    full = detect_signals(bars)
    assert {signal.kind for signal in full} >= {"absorption", "liquidity_sweep", "delta_divergence"}, "fixture exercises several detectors"
    for cut in range(10, len(bars), 7):
        prefix = detect_signals(bars[:cut])
        expected = [signal for signal in full if signal.time < bars[cut].start]
        assert prefix == expected


def test_absorption_and_exhaustion_require_a_new_extreme() -> None:
    # Same heavy-selling bar as the absorption test, but a prior bar already went lower.
    bars = history()
    bars[3] = quiet(3, 98, 104)
    heavy = bar(6, [(100, "30", "2"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=102, close=104)
    assert [s for s in detect_absorption(bars + [heavy], 6, SignalParameters()) if s.direction == "bullish"] == []
    rows = [(100, "1", "1"), (101, "1", "6"), (102, "1", "10"), (103, "1", "4"), (104, "1", "2"), (105, "1", "0.5")]
    bars[4] = quiet(4, 100, 107)
    assert [s for s in detect_exhaustion(bars + [bar(6, rows, open_=100, close=104)], 6, SignalParameters()) if s.direction == "bearish"] == []


def test_divergence_needs_meaningful_opposing_delta_and_repeats_cool_down() -> None:
    bars = [bar(i, [(price, "1", "1") for price in range(100, 105)], open_=101, close=103) for i in range(6)]
    # New high but delta only -0.5 on 13 BTC (< 10%): not a divergence.
    weak = bar(6, [(105, "1.5", "1")] + [(price, "1", "1") for price in range(100, 105)], open_=101, close=104)
    assert detect_delta_divergence(bars + [weak], 6, SignalParameters()) == []
    # Three consecutive strong divergences: only the first is reported within the cooldown.
    series = list(bars)
    for index, top in ((6, 106), (7, 107), (8, 108)):
        series.append(bar(index, [(price, "3", "1") for price in range(top - 5, top + 1)], open_=top - 2, close=top - 1))
    divergences = [signal for signal in detect_signals(series) if signal.kind == "delta_divergence"]
    assert [signal.time for signal in divergences] == [series[6].start]


def test_higher_timeframe_context_equals_a_full_scan() -> None:
    """The backward scan must give exactly what summing over every earlier bar gives."""
    import random
    from datetime import datetime, timedelta, timezone
    from decimal import Decimal

    from app.signals import SignalBar, higher_timeframe_context

    def full_scan(bars, index, higher_seconds):
        bar = bars[index]
        bucket = int(bar.start.timestamp()) // higher_seconds * higher_seconds
        before = previous = Decimal(0)
        count = 0
        for item in bars[:index]:
            item_bucket = int(item.start.timestamp()) // higher_seconds * higher_seconds
            if item_bucket == bucket:
                before += item.delta
            elif item_bucket == bucket - higher_seconds:
                previous += item.delta
                count += 1
        return (previous if count == higher_seconds // bar.seconds else None), before

    rng = random.Random(3)
    start = datetime(2026, 10, 1, 0, 5, tzinfo=timezone.utc)
    bars = [
        SignalBar(start=start + timedelta(minutes=5 * i), seconds=300, levels=(), open_units=None, high_units=None, low_units=None,
                  close_units=None, volume=Decimal(0), delta=Decimal(rng.randint(-5000, 5000)) / 1000, session_cvd=Decimal(0),
                  session_start=start, closed=True)
        for i in range(200)
    ]
    for index in range(len(bars)):
        for higher in (900, 3600):
            context = higher_timeframe_context(bars, index, higher)
            assert (context["previous_delta"], context["delta_before_signal"]) == full_scan(bars, index, higher)
