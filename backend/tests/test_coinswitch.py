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
