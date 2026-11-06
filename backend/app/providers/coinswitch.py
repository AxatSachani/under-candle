import asyncio
from datetime import datetime, timezone
from decimal import Decimal
import orjson
import socketio
import logging
from ..config import settings
from ..models import OrderBookSnapshot, Trade
from ..storage import Storage

logger = logging.getLogger("coinswitch.feed")

EVENT = "FETCH_TRADES_CS_PRO"
BOOK_EVENT = "FETCH_ORDER_BOOK_CS_PRO"

def book_problem(
    bids: tuple[tuple[Decimal, Decimal], ...], asks: tuple[tuple[Decimal, Decimal], ...]
) -> str | None:
    """Why a snapshot is unusable, or None. Bids must be strictly descending, asks strictly
    ascending, all values finite and positive, and the book must not be crossed."""
    for side, levels in (("bid", bids), ("ask", asks)):
        for price, quantity in levels:
            if not price.is_finite() or not quantity.is_finite() or price <= 0 or quantity <= 0:
                return f"non-positive or non-finite {side} level {price} x {quantity}"
    if any(lower[0] <= higher[0] for lower, higher in zip(bids, bids[1:])):
        return "bids not strictly descending"
    if any(higher[0] <= lower[0] for lower, higher in zip(asks, asks[1:])):
        return "asks not strictly ascending"
    if bids and asks and bids[0][0] >= asks[0][0]:
        return f"crossed book: best bid {bids[0][0]} >= best ask {asks[0][0]}"
    return None


class CoinSwitchFeed:
    def __init__(self, storage: Storage):
        self.storage = storage
        self.client = socketio.AsyncClient(
            reconnection=True, reconnection_attempts=0,
            reconnection_delay=1, reconnection_delay_max=30
        )
        self.last_error = None
        self.received = 0
        self.accepted = 0
        self.rejected = 0
        self.ignored_symbol = 0
        self.errors = 0
        self.connected = False
        self.connects = 0
        self.disconnects = 0
        self.last_message_at: datetime | None = None
        self.last_trade_time: datetime | None = None
        self.books_received = 0
        self.books_accepted = 0
        self.books_rejected = 0
        self.books_out_of_order = 0
        self.books_errors = 0
        self.last_book_time: datetime | None = None

        @self.client.event(namespace=settings.coinswitch_namespace)
        async def connect():
            self.connected = True
            self.connects += 1
            logger.info("CoinSwitch connected | namespace=%s | symbol=%s", settings.coinswitch_namespace, settings.symbol)
            await self.client.emit(
                EVENT, {"event": "subscribe", "pair": settings.symbol},
                namespace=settings.coinswitch_namespace
            )
            logger.info("Trade subscription sent | symbol=%s", settings.symbol)
            await self.client.emit(
                BOOK_EVENT, {"event": "subscribe", "pair": settings.symbol},
                namespace=settings.coinswitch_namespace
            )
            logger.info("Order book subscription sent | symbol=%s", settings.symbol)

        @self.client.on(EVENT, namespace=settings.coinswitch_namespace)
        async def on_trades(message):
            self.last_message_at = datetime.now(timezone.utc)
            if not isinstance(message, dict):
                logger.warning("Unexpected trade event payload: %r", message)
                return
            # CoinSwitch sends individual trade objects directly, not always under data.
            if all(key in message for key in ("E", "p", "q", "s", "m")):
                await self.handle({"data": [message]})
                return
            items = message.get("data", [])
            if isinstance(items, dict):
                items = [items]
            if items:
                await self.handle({"data": items})
            else:
                logger.info("Subscription/status event: %s", message)

        @self.client.on(BOOK_EVENT, namespace=settings.coinswitch_namespace)
        async def on_book(message):
            self.last_message_at = datetime.now(timezone.utc)
            await self.handle_book(message)

        @self.client.event(namespace=settings.coinswitch_namespace)
        async def connect_error(data):
            self.connected = False
            self.last_error = str(data)
            logger.error("CoinSwitch connection error: %s", data)

        @self.client.event(namespace=settings.coinswitch_namespace)
        async def disconnect():
            self.connected = False
            self.disconnects += 1
            # Trades executed while disconnected are not recovered: the feed has no
            # trade IDs or sequence numbers, and REST backfill is not wired in.
            logger.warning("CoinSwitch disconnected (%d so far); trades until reconnect are not recovered", self.disconnects)

    async def handle(self, message):
        items = message.get("data", []) if isinstance(message, dict) else []
        if isinstance(items, dict):
            items = [items]
        for item in items:
            self.received += 1
            try:
                ts = int(item["E"])
                price, qty = Decimal(str(item["p"])), Decimal(str(item["q"]))
                symbol = str(item["s"]).upper()
                exchange = str(item.get("e", settings.exchange)).upper()
                maker = item["m"]
                if not isinstance(maker, bool) and maker in (0, 1):
                    maker = bool(maker)
            except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
                self._reject(item, f"unparseable trade: {exc!r}")
                continue
            if symbol != settings.symbol.upper():
                self.ignored_symbol += 1
                continue
            if not isinstance(maker, bool) or not price.is_finite() or not qty.is_finite() or price <= 0 or qty <= 0:
                self._reject(item, "invalid price, quantity or buyer-maker flag")
                continue
            try:
                # buyer-is-maker => seller aggressor; otherwise buyer aggressor.
                side = "SELL" if maker else "BUY"
                now = datetime.now(timezone.utc)
                trade = Trade(
                    event_time=datetime.fromtimestamp(ts / 1000, timezone.utc),
                    received_at=now, exchange=exchange, symbol=symbol,
                    price=price, quantity=qty, quote_quantity=price * qty,
                    aggressor_side=side, buyer_is_maker=maker,
                    raw_payload=orjson.dumps(item).decode()
                )
                await self.storage.save_trade(trade)
                self.accepted += 1
                self.last_trade_time = trade.event_time
            except Exception as exc:
                self.errors += 1
                self.last_error = f"trade handling error: {exc}"
                logger.exception("Failed to store CoinSwitch trade: %s", item)

    async def handle_book(self, message: object) -> None:
        """Validate and store one full order book snapshot.

        CoinSwitch sends the snapshot at the top level (`timestamp`, `bids`, `asks`, `s`),
        although the docs show it wrapped in `data`; both shapes are accepted.
        """
        if isinstance(message, dict) and isinstance(message.get("data"), dict):
            message = message["data"]
        if not isinstance(message, dict) or "bids" not in message or "asks" not in message:
            # Subscription acknowledgements, e.g. {"success": "true", "message": "Subscribed to ..."}.
            logger.info("Order book status event: %s", message)
            return
        self.books_received += 1
        try:
            event_time = datetime.fromtimestamp(int(message["timestamp"]) / 1000, timezone.utc)
            symbol = str(message.get("s", message.get("symbol", ""))).upper()
            bids = tuple((Decimal(str(price)), Decimal(str(quantity))) for price, quantity in message["bids"])
            asks = tuple((Decimal(str(price)), Decimal(str(quantity))) for price, quantity in message["asks"])
        except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
            self._reject_book(message, f"unparseable book: {exc!r}")
            return
        if symbol != settings.symbol.upper():
            self._reject_book(message, f"unexpected symbol {symbol!r}")
            return
        problem = book_problem(bids, asks)
        if problem:
            self._reject_book(message, problem)
            return
        if self.last_book_time is not None and event_time < self.last_book_time:
            # Each snapshot replaces the last; an older one would move the book backwards.
            self.books_out_of_order += 1
            return
        try:
            await self.storage.save_book(
                OrderBookSnapshot(
                    event_time=event_time,
                    received_at=datetime.now(timezone.utc),
                    exchange=settings.exchange,
                    symbol=symbol,
                    bids=bids,
                    asks=asks,
                    raw_payload=orjson.dumps(message).decode(),
                )
            )
            self.books_accepted += 1
            self.last_book_time = event_time
        except Exception as exc:
            self.books_errors += 1
            self.last_error = f"order book handling error: {exc}"
            logger.exception("Failed to store CoinSwitch order book snapshot")

    def _reject_book(self, message: object, reason: str) -> None:
        self.books_rejected += 1
        self.last_error = reason
        if self.books_rejected == 1 or self.books_rejected % 100 == 0:
            logger.warning("Rejected order book snapshot (%d so far): %s | %.300r", self.books_rejected, reason, message)

    def _reject(self, item: object, reason: str) -> None:
        self.rejected += 1
        self.last_error = reason
        if self.rejected == 1 or self.rejected % 100 == 0:
            logger.warning("Rejected CoinSwitch trade (%d so far): %s | %r", self.rejected, reason, item)

    def status(self) -> dict[str, object]:
        return {
            "connected": self.connected,
            "connects": self.connects,
            "disconnects": self.disconnects,
            "received": self.received,
            "accepted": self.accepted,
            "rejected": self.rejected,
            "ignored_symbol": self.ignored_symbol,
            "errors": self.errors,
            "last_message_at": self.last_message_at.isoformat() if self.last_message_at else None,
            "last_trade_time": self.last_trade_time.isoformat() if self.last_trade_time else None,
            "last_error": self.last_error,
            "orderbook": {
                "received": self.books_received,
                "accepted": self.books_accepted,
                "rejected": self.books_rejected,
                "out_of_order": self.books_out_of_order,
                "errors": self.books_errors,
                "last_book_time": self.last_book_time.isoformat() if self.last_book_time else None,
            },
        }

    async def run(self):
        logger.info("CoinSwitchFeed.run() has started")
        while True:
            try:
                logger.info("Connecting to CoinSwitch | url=%s | namespace=%s | path=%s", settings.coinswitch_ws_url, settings.coinswitch_namespace, settings.coinswitch_socket_path)
                await self.client.connect(
                    settings.coinswitch_ws_url,
                    namespaces=[settings.coinswitch_namespace],
                    transports=["websocket"],
                    socketio_path=settings.coinswitch_socket_path,
                    wait=True, wait_timeout=20
                )
                await self.client.wait()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.last_error = str(exc)
                logger.exception("CoinSwitch feed failed; retrying in 3 seconds")
                await asyncio.sleep(3)

    async def stop(self):
        try:
            if self.client.connected:
                await self.client.disconnect()
        except asyncio.CancelledError:
            # disconnect() awaits engine.io's read loop, which is already cancelled when
            # run() was cancelled first. Only propagate if this task itself is cancelled.
            current = asyncio.current_task()
            if current is not None and current.cancelling():
                raise
            logger.info("CoinSwitch client already closed during shutdown")
