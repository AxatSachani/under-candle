from app.providers.pulled_walls import PulledWallDetector

U = 100_000_000
TICK = U // 10  # BTCUSDT: $0.1 tick, so $1 detection rows


def book(mid: float, bid_wall: tuple[float, float] | None = None, ask_wall: tuple[float, float] | None = None):
    """$1 rows of 1 BTC around `mid`, optionally one wall (price, BTC) on a side."""
    centre = int(mid)
    bids = {(centre - offset) * U: 1 * U for offset in range(1, 200)}
    asks = {(centre + offset) * U: 1 * U for offset in range(1, 200)}
    if bid_wall:
        bids[int(bid_wall[0]) * U] = int(bid_wall[1] * U)
    if ask_wall:
        asks[int(ask_wall[0]) * U] = int(ask_wall[1] * U)
    return bids, asks


def run(detector: PulledWallDetector, frames: list[tuple[float, float, tuple | None]], *, trades=()):
    """frames: (seconds, mid, bid wall). trades: (seconds, price, quantity BTC, aggressor)."""
    events = []
    pending = sorted(trades)
    for seconds, mid, wall in frames:
        while pending and pending[0][0] <= seconds:
            _, price, quantity, aggressor = pending.pop(0)
            detector.on_trade(int(price * U), int(quantity * U), aggressor)
        bids, asks = book(mid, bid_wall=wall)
        events += detector.on_book(int(seconds * 1000), bids, asks, min(bids), max(asks))
    return events


def approach_then(wall_after: float, *, rest_until: float = 12.0):
    """A 20 BTC bid wall at 74,980 while price drifts down from 75,030 toward it, then its size changes."""
    frames = [(t / 2, 75_030 - t, (74_980, 20)) for t in range(int(rest_until * 2) + 1)]
    end = rest_until
    frames += [(end + 0.5 * step, 75_030 - rest_until * 2 - 1, (74_980, wall_after)) for step in range(1, 7)]  # 3 s: past the settle delay
    return frames


def test_a_wall_cancelled_as_price_approaches_is_reported_with_its_evidence() -> None:
    detector = PulledWallDetector(TICK)
    events = run(detector, approach_then(0.5))
    assert len(events) == 1
    event = events[0]
    assert event.side == "bid" and event.row_units == 74_980 * U and event.size_before_units == 20 * U and event.size_after_units == U // 2
    assert event.rested_ms >= 12_000 and event.traded_units == 0
    assert event.distance_bps < event.formed_distance_bps <= 10  # it was approached
    assert event.distance_bps == 3.33  # mid 75,005.5 to the row's middle 74,980.5: $25


def test_a_wall_that_was_traded_away_is_not_a_pull() -> None:
    detector = PulledWallDetector(TICK)
    # 18 BTC sold into the wall in the pull window: it was filled, not pulled.
    events = run(detector, approach_then(0.5), trades=[(12.2, 74_980.5, 18, "SELL")])
    assert events == []


def test_buys_do_not_count_as_trading_a_bid_wall() -> None:
    detector = PulledWallDetector(TICK)
    events = run(detector, approach_then(0.5), trades=[(12.2, 74_980.5, 18, "BUY")])
    assert len(events) == 1


def test_short_lived_walls_and_small_changes_are_ignored() -> None:
    assert run(PulledWallDetector(TICK), approach_then(0.5, rest_until=5.0)) == []  # rested only 5 s
    assert run(PulledWallDetector(TICK), approach_then(12.0)) == []  # fell 40%: not a pull


def test_a_wall_cancelled_while_price_moves_away_is_not_reported() -> None:
    detector = PulledWallDetector(TICK)
    frames = [(t / 2, 74_990 + t, (74_980, 20)) for t in range(25)]  # price drifts up, away from the bid wall
    frames += [(12.5 + t / 2, 75_004, (74_980, 0)) for t in range(6)]
    assert run(detector, frames) == []


def test_a_gradual_pull_within_the_window_counts_and_a_row_reports_once_per_cooldown() -> None:
    detector = PulledWallDetector(TICK)
    frames = [(t / 2, 75_000, (74_990, 20)) for t in range(25)]
    frames += [(12.5, 75_000, (74_990, 12)), (13.0, 75_000, (74_990, 5)), (13.5, 75_000, (74_990, 3)), (14.0, 75_000, (74_990, 3)), (15.0, 75_000, (74_990, 3))]  # 75% gone in 0.5 s
    # It comes back and is pulled again 15 s later: inside the cooldown, so not a second event.
    frames += [(15.5 + t / 2, 75_000, (74_990, 20)) for t in range(25)] + [(28 + t / 2, 75_000, (74_990, 0)) for t in range(6)]
    events = run(detector, frames)
    assert len(events) == 1 and events[0].size_after_units == 5 * U and events[0].time_ms == 13_000


def test_walls_are_relative_to_the_book_and_need_a_minimum_value() -> None:
    detector = PulledWallDetector(TICK)
    # 1.2 BTC (~$90k) is neither 5x the typical 1 BTC row nor worth $100k.
    frames = [(t / 2, 75_000, (74_990, 1.2)) for t in range(25)] + [(12.5 + t / 2, 75_000, (74_990, 0)) for t in range(6)]
    assert run(detector, frames) == []
    assert detector.walls == {}


def test_a_reset_forgets_every_wall() -> None:
    detector = PulledWallDetector(TICK)
    run(detector, [(t / 2, 75_000, (74_990, 20)) for t in range(25)])
    assert detector.walls
    detector.reset()
    # After a resync the rebuilt book shows the wall gone: nothing is reported.
    bids, asks = book(75_000)
    assert detector.on_book(13_000, bids, asks, min(bids), max(asks)) == []


def test_fills_reported_late_by_the_trade_stream_still_count_as_fills() -> None:
    detector = PulledWallDetector(TICK)
    # The book shows the wall gone at 12.5 s; its trades arrive 1 s later, inside the settle delay.
    events = run(detector, approach_then(0.5), trades=[(13.5, 74_980.5, 18, "SELL")])
    assert events == []


def test_a_wall_that_refills_before_confirmation_is_not_a_pull() -> None:
    detector = PulledWallDetector(TICK)
    frames = [(t / 2, 75_000, (74_990, 20)) for t in range(25)]
    frames += [(12.5, 75_000, (74_990, 0)), (13.0, 75_000, (74_990, 20))] + [(13.5 + t / 2, 75_000, (74_990, 20)) for t in range(4)]
    assert run(detector, frames) == []


def test_a_wall_that_leaves_the_known_depth_is_dropped_not_reported() -> None:
    detector = PulledWallDetector(TICK)
    for t in range(25):
        bids, asks = book(75_000, bid_wall=(74_990, 20))
        detector.on_book(t * 500, bids, asks, min(bids), max(asks))
    assert ("bid", 74_990 * U) in detector.walls
    # The book trims to its best levels and now ends above the wall's row: its size is unknown.
    for t in range(25, 32):
        bids, asks = book(75_000)
        assert detector.on_book(t * 500, bids, asks, 74_995 * U, max(asks)) == []
    assert detector.walls == {}


def test_a_wall_that_shrank_away_gradually_is_not_reported_when_its_remnant_goes() -> None:
    detector = PulledWallDetector(TICK)
    frames = [(t / 2, 75_000, (74_990, 20)) for t in range(25)]
    # 20 BTC thins to 6 over 20 s (never 70% inside 3 s), then the 6 left is pulled.
    frames += [(12.5 + t / 2, 75_000, (74_990, 20 - t * 0.35)) for t in range(41)]
    frames += [(33.5 + t / 2, 75_000, (74_990, 0)) for t in range(6)]
    assert run(detector, frames) == []
