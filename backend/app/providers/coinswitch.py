import asyncio
from datetime import datetime, timezone
from decimal import Decimal
import orjson
import socketio
import logging
from ..config import settings
from ..models import Trade
from ..storage import Storage

logger = logging.getLogger("coinswitch.feed")

EVENT = "FETCH_TRADES_CS_PRO"

class CoinSwitchFeed:
    def __init__(self, storage: Storage):
        self.storage = storage
        self.client = socketio.AsyncClient(
            reconnection=True, reconnection_attempts=0,
            reconnection_delay=1, reconnection_delay_max=30
        )
        self.last_error = None
        self.received = 0
        self.persisted = 0

        @self.client.event(namespace=settings.coinswitch_namespace)
        async def connect():
            logger.info("CoinSwitch connected | namespace=%s | symbol=%s", settings.coinswitch_namespace, settings.symbol)
            await self.client.emit(
                EVENT, {"event": "subscribe", "pair": settings.symbol},
                namespace=settings.coinswitch_namespace
            )
            logger.info("Trade subscription sent | symbol=%s", settings.symbol)

        @self.client.on(EVENT, namespace=settings.coinswitch_namespace)
        async def on_trades(message):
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

        @self.client.event(namespace=settings.coinswitch_namespace)
        async def connect_error(data):
            self.last_error = str(data)
            logger.error("CoinSwitch connection error: %s", data)

        @self.client.event(namespace=settings.coinswitch_namespace)
        async def disconnect():
            logger.warning("CoinSwitch disconnected")

    async def handle(self, message):
        items = message.get("data", []) if isinstance(message, dict) else []
        if isinstance(items, dict):
            items = [items]
        for item in items:
            try:
                ts = int(item["E"])
                price, qty = Decimal(str(item["p"])), Decimal(str(item["q"]))
                symbol = str(item["s"]).upper()
                exchange = str(item.get("e", settings.exchange)).upper()
                maker = bool(item["m"])
                if symbol != settings.symbol.upper() or price <= 0 or qty <= 0:
                    continue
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
                self.received += 1
                await self.storage.save_trade(trade)
                self.persisted += 1
            except Exception as exc:
                self.last_error = f"trade handling error: {exc}"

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
        if self.client.connected:
            await self.client.disconnect()
