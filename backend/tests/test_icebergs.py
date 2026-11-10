from app.providers.icebergs import IcebergDetector

U = 100_000_000
P = 75_000 * U  # the level under test (a bid unless said otherwise)


def book(detector: IcebergDetector, bid_size: float = 1, best_bid: int = P, best_ask: int = P + U):
    return detector.on_book({P: int(bid_size * U)}, {best_ask: U}, best_bid, best_ask)


def start(detector: IcebergDetector, size: float, at: int = 0) -> None:
    """The level appears with `size` shown (also the first diff: watching starts here)."""
    detector.on_depth(at, [("bid", P, 0, int(size * U))])


def test_a_fill_the_book_showed_is_not_hidden() -> None:
    detector = IcebergDetector()
    start(detector, 5)
    detector.on_trade(1000, P, 3 * U, "SELL")
    detector.on_depth(1100, [("bid", P, 5 * U, 2 * U)])  # the fill, reported by depth after the trade
    book(detector, 2)
    episode = detector.episodes[("bid", P)]
    assert (episode.traded_units, episode.hidden_units, episode.shown_max_units) == (3 * U, 0, 5 * U)


def test_more_than_shown_is_hidden_and_a_refilling_level_becomes_a_candidate() -> None:
    detector = IcebergDetector()
    start(detector, 0.1)
    at = 1000
    for _ in range(5):  # five 2 BTC sells into a level showing 0.1, refilled to 0.1 each time
        detector.on_trade(at, P, 2 * U, "SELL")
        detector.on_depth(at + 50, [("bid", P, U // 10, U // 10)])
        at += 1000
    book(detector, 0.1)
    episode = detector.episodes[("bid", P)]
    assert episode.hidden_units == 5 * 19 * U // 10 and episode.hidden_trades == 5 and episode.shown_max_units == U // 10
    assert book(detector, 0.1) == []  # still trading recently: open
    detector.on_depth(at + 6000, [("ask", P + 2 * U, 0, U)])  # the book moves on; 5 s quiet
    [candidate] = book(detector, 0.1)
    assert (candidate.side, candidate.price_units, candidate.traded_units, candidate.trades, candidate.outcome) == ("bid", P, 10 * U, 5, "held")
    assert candidate.start_ms == 1000


def test_a_depth_update_arriving_after_the_trade_message_cannot_fake_hidden_size() -> None:
    detector = IcebergDetector()
    start(detector, 5)
    detector.on_trade(1000, P, 3 * U, "SELL")  # the trade message arrives first
    detector.on_depth(900, [("bid", P, 5 * U, 4 * U)])  # an earlier change, delivered late
    book(detector, 4)  # the book has not passed 1000 yet: the trade waits
    assert detector.pending and not detector.episodes
    detector.on_depth(1100, [("bid", P, 4 * U, U)])
    book(detector, 1)
    episode = detector.episodes[("bid", P)]
    assert episode.hidden_units == 0 and episode.shown_max_units == 4 * U


def test_trades_taking_the_same_shown_size_count_it_once() -> None:
    detector = IcebergDetector()
    start(detector, 2)
    detector.on_trade(1000, P, 3 * U // 2, "SELL")
    detector.on_trade(1001, P, 3 * U // 2, "SELL")  # same book state: only 0.5 of it was left
    detector.on_depth(1100, [("bid", P, 2 * U, 0)])
    book(detector, 0)
    assert detector.episodes[("bid", P)].hidden_units == U


def test_a_level_unchanged_in_the_window_uses_its_current_size() -> None:
    detector = IcebergDetector()
    start(detector, 0, at=0)
    detector.on_depth(0, [("ask", P + U, 0, U)])
    detector.on_trade(1000, P, U, "SELL")
    detector.on_depth(1200, [("ask", P + U, U, 2 * U)])
    detector.changes.pop(("bid", P))  # as if its last change was long ago
    book(detector, 3)  # 3 BTC shown, unchanged: the 1 BTC fill was visible
    assert detector.episodes[("bid", P)].hidden_units == 0


def test_buys_are_compared_with_the_asks_and_a_level_price_went_through_is_broken() -> None:
    detector = IcebergDetector()
    ask = P + U
    detector.on_depth(0, [("ask", ask, 0, U // 10)])
    detector.on_trade(1000, ask, 2 * U, "BUY")
    detector.on_depth(1100, [("ask", ask, U // 10, 0)])
    [candidate] = detector.on_book({P: U}, {ask + U: U}, P, ask + U)  # best ask now above it
    assert (candidate.side, candidate.outcome, candidate.hidden_units) == ("ask", "broken", 19 * U // 10)


def test_trades_before_watching_began_and_small_hidden_fills_are_not_recorded() -> None:
    detector = IcebergDetector()
    detector.on_trade(500, P, 5 * U, "SELL")  # no diff seen yet: earlier changes unknown
    start(detector, 0.1, at=600)
    assert not detector.pending
    detector.on_trade(1000, P, U // 4, "SELL")  # 0.15 hidden: ~$11k, under the $25k floor
    detector.on_depth(1100, [("bid", P, U // 10, U // 10)])
    book(detector, 0.1)
    detector.on_depth(8000, [("ask", P + 2 * U, 0, U)])
    assert book(detector, 0.1) == [] and not detector.episodes


def test_a_reset_forgets_everything_and_waits_for_the_next_diff() -> None:
    detector = IcebergDetector()
    start(detector, 0.1)
    detector.on_trade(1000, P, 2 * U, "SELL")
    detector.reset()
    assert not (detector.changes or detector.pending or detector.episodes) and detector.watch_from_ms is None
    detector.on_trade(2000, P, 2 * U, "SELL")
    assert not detector.pending
