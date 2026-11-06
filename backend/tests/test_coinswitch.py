import asyncio
from decimal import Decimal

from app.providers.coinswitch import CoinSwitchFeed


class MemoryStorage:
    def __init__(self) -> None:
        self.trades = []

    async def save_trade(self, trade) -> None:
        self.trades.append(trade)


def test_direct_and_array_payloads_preserve_decimals_and_classify_aggressor() -> None:
    async def run() -> None:
        storage = MemoryStorage()
        feed = CoinSwitchFeed(storage)
        await feed.handle({"data": {"E": 1_700_000_000_000, "p": "80512.12345678", "q": "0.00400001", "s": "BTCUSDT", "m": False}})
        await feed.handle({"data": [{"E": 1_700_000_000_001, "p": "80513.1", "q": "0.01", "s": "BTCUSDT", "m": True}]})
        assert len(storage.trades) == 2
        assert storage.trades[0].price == Decimal("80512.12345678")
        assert storage.trades[0].quantity == Decimal("0.00400001")
        assert storage.trades[0].aggressor_side == "BUY"
        assert storage.trades[1].aggressor_side == "SELL"

    asyncio.run(run())


def test_invalid_trade_is_not_saved() -> None:
    async def run() -> None:
        storage = MemoryStorage()
        feed = CoinSwitchFeed(storage)
        await feed.handle({"data": [{"E": 1_700_000_000_000, "p": "0", "q": "1", "s": "BTCUSDT", "m": False}]})
        assert storage.trades == []

    asyncio.run(run())


class FailingStorage:
    async def save_trade(self, trade) -> None:
        raise RuntimeError("queue unavailable")


def test_rejections_are_counted_not_silent() -> None:
    async def run() -> None:
        storage = MemoryStorage()
        feed = CoinSwitchFeed(storage)
        await feed.handle(
            {
                "data": [
                    {"E": 1, "p": "NaN", "q": "1", "s": "BTCUSDT", "m": False},
                    {"E": 1, "p": "100", "q": "1", "s": "BTCUSDT", "m": "false"},
                    {"E": 1, "p": "100", "s": "BTCUSDT", "m": False},
                    {"E": 1, "p": "100", "q": "1", "s": "ETHUSDT", "m": False},
                    {"E": 1, "p": "100", "q": "1", "s": "BTCUSDT", "m": 1},
                ]
            }
        )
        status = feed.status()
        assert status["received"] == 5
        assert status["rejected"] == 3
        assert status["ignored_symbol"] == 1
        assert status["accepted"] == 1
        assert storage.trades[0].aggressor_side == "SELL"

    asyncio.run(run())


def test_storage_failure_is_counted_and_later_trades_continue() -> None:
    async def run() -> None:
        feed = CoinSwitchFeed(FailingStorage())
        await feed.handle({"data": [{"E": 1, "p": "100", "q": "1", "s": "BTCUSDT", "m": False}] * 2})
        assert feed.status()["errors"] == 2
        assert feed.status()["accepted"] == 0

    asyncio.run(run())


def test_stop_after_cancelled_run_does_not_raise() -> None:
    async def run() -> None:
        feed = CoinSwitchFeed(MemoryStorage())

        async def cancelled_disconnect() -> None:
            raise asyncio.CancelledError

        feed.client.connected = True
        feed.client.disconnect = cancelled_disconnect
        await feed.stop()

    asyncio.run(run())


class BookStorage:
    def __init__(self) -> None:
        self.books = []

    async def save_book(self, book) -> None:
        self.books.append(book)


def book(timestamp=1_793_902_961_032, bids=None, asks=None, symbol="BTCUSDT"):
    return {
        "timestamp": timestamp,
        "bids": bids if bids is not None else [["76090.10", "0.596"], ["76089.60", "0.686"]],
        "asks": asks if asks is not None else [["76090.20", "4.912"], ["76090.80", "3.844"]],
        "s": symbol,
    }


def test_order_book_snapshot_is_parsed_exactly_in_both_payload_shapes() -> None:
    async def run() -> None:
        storage = BookStorage()
        feed = CoinSwitchFeed(storage)
        await feed.handle_book({"success": "true", "message": "Subscribed to FETCH_ORDER_BOOK_CS_PRO_EXCHANGE_2_BTCUSDT"})
        await feed.handle_book(book())
        await feed.handle_book({"data": {**book(timestamp=1_793_902_961_232), "symbol": "BTCUSDT"}})
        assert len(storage.books) == 2
        first = storage.books[0]
        assert first.bids[0] == (Decimal("76090.10"), Decimal("0.596"))
        assert first.asks[1] == (Decimal("76090.80"), Decimal("3.844"))
        assert first.event_time.year == 2026
        assert feed.status()["orderbook"]["received"] == 2
        assert feed.status()["orderbook"]["accepted"] == 2

    asyncio.run(run())


def test_invalid_order_books_are_rejected_and_counted() -> None:
    async def run() -> None:
        storage = BookStorage()
        feed = CoinSwitchFeed(storage)
        await feed.handle_book(book(bids=[["76091", "1"]], asks=[["76090", "1"]]))  # crossed
        await feed.handle_book(book(bids=[["76080", "1"], ["76085", "1"]]))  # bids ascending
        await feed.handle_book(book(asks=[["76095", "1"], ["76094", "1"]]))  # asks descending
        await feed.handle_book(book(bids=[["76080", "0"]]))  # zero quantity
        await feed.handle_book(book(symbol="ETHUSDT"))
        await feed.handle_book({"timestamp": "x", "bids": [], "asks": []})
        assert storage.books == []
        assert feed.status()["orderbook"]["rejected"] == 6

    asyncio.run(run())


def test_older_order_book_snapshot_does_not_replace_a_newer_one() -> None:
    async def run() -> None:
        storage = BookStorage()
        feed = CoinSwitchFeed(storage)
        await feed.handle_book(book(timestamp=2_000))
        await feed.handle_book(book(timestamp=1_000))
        assert len(storage.books) == 1
        assert feed.status()["orderbook"]["out_of_order"] == 1

    asyncio.run(run())
