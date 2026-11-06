import asyncio
from datetime import datetime, timezone
from decimal import Decimal

from app.markets import Market
from app.providers.binance import BinanceFeed, parse_agg_trade

MARKET = Market(
    exchange="BINANCE_USDM", provider="BINANCE", label="Binance", symbol="BTCUSDT", price_tick=Decimal("0.1"),
    tick_source="test", depth_levels=20, book_interval_ms=500, trade_ids=True,
)


class FakeStorage:
    def __init__(self) -> None:
        self.trades = []
        self.live = []
        self.books = []

    async def save_trade(self, trade, *, live: bool = True) -> None:
        self.trades.append(trade)
        self.live.append(live)

    async def save_book(self, book) -> None:
        self.books.append(book)


def agg(trade_id: int, *, maker: bool = False, price: str = "75000.10", quantity: str = "0.004", rest: bool = False) -> dict:
    item = {"a": trade_id, "p": price, "q": quantity, "nq": quantity, "f": trade_id * 2, "l": trade_id * 2, "T": 1793970000000 + trade_id, "m": maker}
    return item if rest else {"e": "aggTrade", "E": item["T"] + 100, "s": "BTCUSDT", **item}


def test_parse_maps_buyer_maker_to_aggressor_side_and_keeps_exact_values() -> None:
    now = datetime.now(timezone.utc)
    trade_id, trade = parse_agg_trade(agg(7, maker=True, price="75000.10", quantity="0.123"), MARKET, now)
    assert trade_id == 7
    assert (trade.aggressor_side, trade.buyer_is_maker, trade.exchange) == ("SELL", True, "BINANCE_USDM")
    assert trade.price == Decimal("75000.10") and trade.quantity == Decimal("0.123")
    assert trade.event_time == datetime.fromtimestamp((1793970000000 + 7) / 1000, timezone.utc)
    assert '"a":7' in trade.raw_payload
    _, buy = parse_agg_trade(agg(8, maker=False), MARKET, now)
    assert buy.aggressor_side == "BUY"


def test_live_ids_skip_duplicates_and_queue_exact_missing_ranges() -> None:
    storage = FakeStorage()
    feed = BinanceFeed(storage, MARKET)

    async def run() -> None:
        for trade_id in (100, 101, 101, 99, 105, 106):
            await feed.handle_trade(agg(trade_id))

    asyncio.run(run())
    assert [int(t.raw_payload.split('"a":')[1].split(",")[0]) for t in storage.trades] == [100, 101, 105, 106]
    assert feed.duplicates == 2
    assert list(feed.backfill_ranges) == [(102, 104)]


def test_restart_resumes_after_the_last_stored_id() -> None:
    storage = FakeStorage()
    feed = BinanceFeed(storage, MARKET)
    feed.last_id = 500  # what resume() reads from ClickHouse
    asyncio.run(feed.handle_trade(agg(510)))
    assert list(feed.backfill_ranges) == [(501, 509)]


def test_backfill_stores_only_the_requested_ids_and_reports_unpublished_ones(monkeypatch) -> None:
    storage = FakeStorage()
    feed = BinanceFeed(storage, MARKET)
    pages = {102: [agg(102, rest=True), agg(104, rest=True)], 105: [agg(106, rest=True), agg(107, rest=True)]}
    requests = []

    async def fake_fetch(**parameters):
        requests.append(parameters["fromId"])
        return pages[parameters["fromId"]]

    async def no_sleep(_seconds):
        return None

    monkeypatch.setattr(feed, "fetch_agg_trades", fake_fetch)
    monkeypatch.setattr("app.providers.binance.asyncio.sleep", no_sleep)
    asyncio.run(feed.backfill(102, 106))
    stored = [int(t.raw_payload.split('"a":')[1].split(",")[0]) for t in storage.trades]
    assert stored == [102, 104, 106], "107 is outside the range"
    assert feed.backfill_missing_ids == 2, "103 and 105 were not returned by the endpoint"
    assert requests == [102, 105]
    assert storage.live == [False, False, False], "re-fetched history is stored but not published live"


def book(time_ms: int, bids, asks) -> dict:
    return {"e": "depthUpdate", "E": time_ms + 1, "T": time_ms, "s": "BTCUSDT", "b": bids, "a": asks}


def test_books_are_validated_and_never_move_backwards() -> None:
    storage = FakeStorage()
    feed = BinanceFeed(storage, MARKET)

    async def run() -> None:
        await feed.handle_book(book(2000, [["100.2", "1"], ["100.1", "2"]], [["100.3", "1"]]))
        await feed.handle_book(book(1500, [["100.2", "1"]], [["100.3", "1"]]))  # older
        await feed.handle_book(book(2500, [["100.4", "1"]], [["100.3", "1"]]))  # crossed

    asyncio.run(run())
    assert len(storage.books) == 1
    assert storage.books[0].bids == ((Decimal("100.2"), Decimal("1")), (Decimal("100.1"), Decimal("2")))
    assert storage.books[0].exchange == "BINANCE_USDM"
    assert (feed.books_out_of_order, feed.books_rejected) == (1, 1)
