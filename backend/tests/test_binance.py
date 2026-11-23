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

    # Everything queued is "stored" at once here; the real wait is tested in test_storage.py.
    def trades_mark(self) -> int:
        return len(self.trades)

    async def wait_trades_stored(self, mark: int, timeout: float = 60.0) -> bool:
        self.waited_for = mark
        return True

    async def publish_data_changed(self, exchange, symbol, start, end, reason) -> None:
        self.changed = getattr(self, "changed", []) + [(exchange, symbol, start, end, reason)]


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
    # Once the re-fetched trades are stored, live clients hear which span of history changed.
    assert storage.waited_for == 3
    assert storage.changed == [("BINANCE_USDM", "BTCUSDT", storage.trades[0].event_time, storage.trades[-1].event_time, "backfill")]


def test_a_backfill_that_fails_midway_resumes_where_it_stopped_and_stores_nothing_twice(monkeypatch) -> None:
    storage = FakeStorage()
    feed = BinanceFeed(storage, MARKET)
    attempts = {"count": 0}
    requests = []

    async def fake_fetch(**parameters):
        start = parameters["fromId"]
        requests.append(start)
        # The connection drops after the first page of the first attempt (the host slept).
        if start == 103 and attempts["count"] == 0:
            attempts["count"] += 1
            raise ConnectionError("Server disconnected")
        return [agg(trade_id, rest=True) for trade_id in range(start, min(start + 3, 111))]

    real_sleep = asyncio.sleep

    async def no_sleep(_seconds):
        await real_sleep(0)

    monkeypatch.setattr(feed, "fetch_agg_trades", fake_fetch)
    monkeypatch.setattr("app.providers.binance.asyncio.sleep", no_sleep)

    async def run() -> None:
        feed.queue_backfill(100, 110)
        worker = asyncio.create_task(feed._backfill_worker())
        for _ in range(200):
            await real_sleep(0)
            if not feed.backfill_ranges:
                break
        worker.cancel()

    asyncio.run(run())
    stored = [int(t.raw_payload.split('"a":')[1].split(",")[0]) for t in storage.trades]
    assert stored == list(range(100, 111)), "every ID once, in order"
    assert feed.backfill_errors == 1
    assert requests == [100, 103, 103, 106, 109], "the retry starts at the first ID not yet stored"
    assert not feed.backfill_ranges


def book(time_ms: int, bids, asks) -> dict:
    return {"e": "depthUpdate", "E": time_ms + 1, "T": time_ms, "s": "BTCUSDT", "b": bids, "a": asks}


class BookStorage(FakeStorage):
    def __init__(self) -> None:
        super().__init__()
        self.rows: dict[str, dict] = {}
        self.depth: list[list] = []

    async def publish_book_rows(self, exchange, symbol, row_size, payload) -> None:
        self.rows[payload["row_size"]] = payload

    async def save_depth(self, row) -> None:
        self.depth.append(row)


def depth_event(first: int, final: int, previous: int, bids=(), asks=()) -> dict:
    return {"e": "depthUpdate", "E": 1793970000100, "T": 1793970000000 + final, "s": "BTCUSDT", "U": first, "u": final, "pu": previous,
            "b": [list(level) for level in bids], "a": [list(level) for level in asks]}


SNAPSHOT = {"lastUpdateId": 100, "bids": [["75000.0", "1"], ["74995.0", "2"], ["74981.3", "4"]], "asks": [["75000.1", "3"], ["75012.0", "5"]]}


def test_local_book_replays_buffered_events_and_emits_top_rows_and_depth() -> None:
    storage = BookStorage()
    feed = BinanceFeed(storage, MARKET)

    async def run() -> None:
        feed._resync("test start", None)
        await feed.handle_depth(depth_event(90, 99, 89, bids=[["75000.0", "9"]]))  # before the snapshot
        await feed.handle_depth(depth_event(99, 101, 98, bids=[["75000.0", "1.5"]]))
        feed.load_snapshot(SNAPSHOT)
        await feed.handle_depth(depth_event(102, 103, 101, asks=[["75000.1", "0"], ["75000.2", "0.25"]]))
        await feed.emit_book(store_depth=True)

    asyncio.run(run())
    assert feed.book.synced and feed.book.last_update_id == 103
    assert feed.book_stale_events == 1
    [top] = storage.books
    assert top.bids[0] == (Decimal("75000.0"), Decimal("1.5")) and top.asks[0] == (Decimal("75000.2"), Decimal("0.25"))
    assert storage.rows["10"]["bids"][:2] == [["75000.00000000", "1.50000000"], ["74990.00000000", "2.00000000"]]
    assert storage.rows["10"]["asks"] == [["75000.00000000", "0.25000000"], ["75010.00000000", "5.00000000"]]
    [depth] = storage.depth  # $1 rows
    assert depth[4] == [Decimal("75000"), Decimal("74995"), Decimal("74981")] and depth[5] == [Decimal("1.5"), Decimal("2"), Decimal("4")]


def test_a_missed_update_rebuilds_the_book_and_nothing_is_emitted_meanwhile() -> None:
    storage = BookStorage()
    feed = BinanceFeed(storage, MARKET)

    async def run() -> None:
        feed._resync("test start", None)
        await feed.handle_depth(depth_event(99, 101, 98))
        feed.load_snapshot(SNAPSHOT)
        await feed.handle_depth(depth_event(105, 106, 104))  # pu 104 != 101
        assert feed.book_resync.is_set() and feed.book.last_update_id is None
        await feed.emit_book(store_depth=True)

    asyncio.run(run())
    assert feed.book_resyncs == 2  # the start, then the gap
    assert storage.books == [], "an out-of-sync book is never emitted"
    assert list(feed.book_buffer) == [depth_event(105, 106, 104)], "the event that revealed the gap is kept for the new snapshot"


def test_depth_events_for_other_symbols_are_rejected() -> None:
    feed = BinanceFeed(BookStorage(), MARKET)
    asyncio.run(feed.handle_depth({**depth_event(1, 2, 0), "s": "ETHUSDT"}))
    assert feed.books_rejected == 1


def test_spot_trades_are_stored_but_never_published_and_backfills_are_announced_for_the_perp(monkeypatch) -> None:
    from app.markets import SPOT_EXCHANGE
    from app.providers.binance_spot import BinanceSpotTrades

    async def run() -> None:
        storage = FakeStorage()
        feed = BinanceSpotTrades(storage, MARKET)
        assert feed.market.exchange == SPOT_EXCHANGE and feed.market.symbol == MARKET.symbol
        await feed.handle_trade(agg(10))
        await feed.handle_trade(agg(11))
        assert [trade.exchange for trade in storage.trades] == [SPOT_EXCHANGE, SPOT_EXCHANGE]
        assert storage.live == [False, False], "spot is a reference series: no live fan-out, no alert listeners"
        # A gap is still exact and queued for backfill by ID, like the perpetual's.
        await feed.handle_trade(agg(14))
        assert list(feed.backfill_ranges) == [(12, 13)]

        async def fake_fetch(**parameters):
            return [agg(12, rest=True), agg(13, rest=True)]

        async def no_sleep(_seconds):
            return None

        monkeypatch.setattr(feed, "fetch_agg_trades", fake_fetch)
        monkeypatch.setattr("app.providers.binance.asyncio.sleep", no_sleep)
        await feed.backfill(12, 13)
        # The perpetual's charts show the spot CVD, so that is the market the change is announced for.
        assert storage.changed[0][:2] == (MARKET.exchange, MARKET.symbol)
        status = feed.status()
        assert "orderbook" not in status and status["reference_for"] == MARKET.id

    asyncio.run(run())


class WallStorage(BookStorage):
    def __init__(self) -> None:
        super().__init__()
        self.pulled: list[tuple[str, str, object]] = []
        self.icebergs: list[tuple[str, str, object]] = []

    async def save_iceberg_candidate(self, exchange, symbol, candidate) -> None:
        self.icebergs.append((exchange, symbol, candidate))

    async def save_pulled_wall(self, exchange, symbol, event) -> None:
        self.pulled.append((exchange, symbol, event))


WALL_SNAPSHOT = {
    "lastUpdateId": 100,
    "bids": [[f"{75_000 - k}.0", "20" if k == 10 else "1"] for k in range(100)],  # a 20 BTC wall at 74,990
    "asks": [[f"{75_000 + k}.1", "1"] for k in range(100)],
}


def wall_feed() -> tuple[BinanceFeed, WallStorage]:
    storage = WallStorage()
    feed = BinanceFeed(storage, MARKET)
    feed._resync("test start", None)
    feed.load_snapshot(WALL_SNAPSHOT)
    asyncio.run(feed.handle_depth(depth_event(99, 100, 98)))  # the first event spans the snapshot: synced
    assert feed.book.synced
    feed.trades_connected = True
    return feed, storage


async def step(feed: BinanceFeed, update: int, seconds: float, bids=()) -> None:
    """One depth update at `seconds` of book time (touching a far ask so the book changed), then an emit."""
    feed.last_trade_message_at = datetime.now(timezone.utc)  # the trade stream is live
    event = depth_event(update, update, update - 1, bids=bids, asks=[["75090.1", str(1 + update % 2)]])
    event["T"] = 1793970000000 + int(seconds * 1000)
    await feed.handle_depth(event)
    await feed.emit_book(store_depth=False)


def test_the_feed_reports_a_wall_pulled_from_its_local_book() -> None:
    feed, storage = wall_feed()

    async def run() -> None:
        update = 101
        for t in range(25):  # 12 s resting
            await step(feed, update, t / 2)
            update += 1
        await step(feed, update, 12.5, bids=[["74990.0", "0.5"]])
        for t in range(1, 6):
            await step(feed, update + t, 12.5 + t / 2)

    asyncio.run(run())
    [(exchange, symbol, event)] = storage.pulled
    assert (exchange, symbol, event.side, event.row_units, event.size_before_units) == ("BINANCE_USDM", "BTCUSDT", "bid", 74_990 * 10**8, 20 * 10**8)
    assert event.time_ms == 1793970012500
    assert feed.status()["pulled_walls"]["detected"] == 1


def test_a_trade_gap_or_a_silent_trade_stream_makes_the_detector_start_over() -> None:
    feed, storage = wall_feed()

    async def run() -> None:
        for t in range(4):
            await step(feed, 101 + t, t / 2)
        assert feed.wall_detector.walls
        await feed.handle_trade(agg(1))
        await feed.handle_trade(agg(5))  # 2..4 missing: they may have filled a wall
        assert not feed.wall_detector.walls
        await step(feed, 105, 2.5)
        assert feed.wall_detector.walls
        feed.last_trade_message_at = datetime(2020, 1, 1, tzinfo=timezone.utc)  # no trade for years
        event = depth_event(106, 106, 105, asks=[["75090.1", "7"]])
        event["T"] = 1793970003000
        await feed.handle_depth(event)
        await feed.emit_book(store_depth=False)
        assert not feed.wall_detector.walls

    asyncio.run(run())
    assert storage.pulled == []


def test_the_feed_records_a_level_that_kept_filling_more_than_it_showed() -> None:
    feed, storage = wall_feed()  # 1 BTC bid shown at 75,000.0
    base = 1793970000000

    async def run() -> None:
        update = 101
        for trade_id in range(1, 6):
            at = base + trade_id * 1000
            sell = agg(trade_id, maker=True, price="75000.0", quantity="2")
            sell["T"] = at
            await feed.handle_trade(sell)  # 2 BTC sold into 1 BTC shown...
            refill = depth_event(update, update, update - 1, bids=[["75000.0", "1"]])  # ...and 1 BTC shown again
            refill["T"] = at + 50
            await feed.handle_depth(refill)
            await feed.emit_book(store_depth=False)
            update += 1
        later = depth_event(update, update, update - 1, asks=[["75090.1", "3"]])
        later["T"] = base + 12_000  # 7 s without a trade there: the episode ends
        feed.last_trade_message_at = datetime.now(timezone.utc)
        await feed.handle_depth(later)
        await feed.emit_book(store_depth=False)

    asyncio.run(run())
    [(exchange, symbol, candidate)] = storage.icebergs
    assert (exchange, symbol, candidate.side, candidate.price_units) == ("BINANCE_USDM", "BTCUSDT", "bid", 75_000 * 10**8)
    assert (candidate.traded_units, candidate.hidden_units, candidate.hidden_trades, candidate.outcome) == (10 * 10**8, 5 * 10**8, 5, "held")
    assert feed.status()["iceberg_candidates"]["recorded"] == 1
