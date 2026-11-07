import pytest

from app.providers.orderbook import BookGap, LocalOrderBook, to_units


def event(first, final, previous, bids=(), asks=()):
    return {"e": "depthUpdate", "T": 1, "U": first, "u": final, "pu": previous, "b": [list(level) for level in bids], "a": [list(level) for level in asks]}


def snapshot_book() -> LocalOrderBook:
    book = LocalOrderBook()
    book.load_snapshot(100, bids=[["75000.0", "1"], ["74999.9", "2"]], asks=[["75000.1", "3"], ["75000.5", "0.5"]])
    return book


def test_events_before_the_snapshot_are_dropped_and_the_first_must_cover_it() -> None:
    book = snapshot_book()
    assert book.apply(event(90, 99, 89, bids=[["75000.0", "9"]])) is False, "older than the snapshot"
    assert book.bids[to_units("75000.0")] == to_units("1")
    assert book.apply(event(95, 105, 94, bids=[["75000.0", "4"]]))
    assert book.synced and book.last_update_id == 105 and book.bids[to_units("75000.0")] == to_units("4")


def test_a_first_event_after_a_hole_or_a_broken_chain_forces_a_rebuild() -> None:
    book = snapshot_book()
    with pytest.raises(BookGap):
        book.apply(event(101, 110, 100))  # begins after the snapshot ID: update 100 is not covered
    book = snapshot_book()
    book.apply(event(99, 101, 98))
    book.apply(event(102, 103, 101))
    with pytest.raises(BookGap):
        book.apply(event(106, 108, 105))  # pu 105 != 103: an update was missed


def test_quantities_are_absolute_and_zero_removes_the_level() -> None:
    book = snapshot_book()
    book.apply(event(100, 100, 99, bids=[["74999.9", "0"], ["74999.0", "1.25"]], asks=[["75000.1", "0.75"]]))
    assert to_units("74999.9") not in book.bids
    assert book.bids[to_units("74999.0")] == to_units("1.25")
    assert book.asks[to_units("75000.1")] == to_units("0.75")


def test_a_crossed_book_is_treated_as_corrupt() -> None:
    book = snapshot_book()
    with pytest.raises(BookGap):
        book.apply(event(100, 101, 99, bids=[["75000.2", "1"]]))


def test_rows_group_levels_by_floor_price_nearest_the_touch() -> None:
    book = LocalOrderBook()
    book.load_snapshot(1, bids=[["75000.0", "1"], ["74999.9", "2"], ["74995.0", "4"], ["74980.0", "8"]],
                       asks=[["75000.1", "3"], ["75009.9", "0.5"], ["75010.0", "6"]])
    bids, asks = book.grouped(to_units("10"), rows=2)
    assert bids == [(to_units("75000"), to_units("1")), (to_units("74990"), to_units("6"))]
    assert asks == [(to_units("75000"), to_units("3.5")), (to_units("75010"), to_units("6"))]
    assert book.top(1) == ([(to_units("75000.0"), to_units("1"))], [(to_units("75000.1"), to_units("3"))])


def test_values_with_more_than_eight_decimals_are_rejected() -> None:
    with pytest.raises(ValueError):
        to_units("0.000000001")


def test_trim_keeps_only_the_best_levels_per_side() -> None:
    book = LocalOrderBook()
    book.load_snapshot(1, bids=[[str(100 - i), "1"] for i in range(5)], asks=[[str(101 + i), "1"] for i in range(5)])
    book.trim(2)
    assert sorted(book.bids) == [to_units("99"), to_units("100")]
    assert sorted(book.asks) == [to_units("101"), to_units("102")]


def test_reads_never_include_levels_beyond_the_maintained_depth() -> None:
    book = LocalOrderBook(max_levels=2)
    book.load_snapshot(1, bids=[["100", "1"], ["99", "1"], ["1", "50"]], asks=[["101", "1"], ["102", "1"], ["900", "50"]])
    assert book.grouped(to_units("1000"), rows=10) == ([(0, to_units("2"))], [(0, to_units("2"))])
    assert book.top(5) == ([(to_units("100"), to_units("1")), (to_units("99"), to_units("1"))], [(to_units("101"), to_units("1")), (to_units("102"), to_units("1"))])
