"""Binance USD-M futures public market data: aggregate trades and partial order books.

Every aggregate trade carries a sequential ID (`a`). A jump in IDs is an
exact gap, and the missing range is re-fetched from the public REST endpoint
/fapi/v1/aggTrades by ID, so trades missed during a reconnect (or while the backend was
down, up to `binance_backfill_max_hours`) are recovered without duplicates. Order books
have no history endpoint: snapshots missed while offline stay missing.

One aggregate trade is the fills of one taker order at one price; quantity `q` includes
all fills (`nq`, which excludes RPI orders, is kept in the raw payload only).
"""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from datetime import datetime, timezone
from decimal import Decimal

import aiohttp
import orjson

from ..config import settings
from ..markets import Market
from ..models import OrderBookSnapshot, Trade
from ..storage import Storage
from .validation import book_problem

logger = logging.getLogger("binance.feed")

REST_PAGE = 1000
# aggTrades costs 20 weight; ~100 calls a minute stays well under the 2400/min IP limit.
REST_PAUSE_SECONDS = 0.6
# Binance streams BTCUSDT trades many times a second; this long a silence means a dead socket.
STALE_SECONDS = 60
MAX_RECONNECT_DELAY = 30


def parse_agg_trade(item: dict, market: Market, received_at: datetime) -> tuple[int, Trade]:
    """(aggregate ID, Trade) from a stream or REST aggTrade object; raises on bad input."""
    trade_id = int(item["a"])
    price, quantity = Decimal(str(item["p"])), Decimal(str(item["q"]))
    maker = item["m"]
    if not isinstance(maker, bool):
        raise ValueError(f"buyer-maker flag must be a bool, got {maker!r}")
    if not price.is_finite() or not quantity.is_finite() or price <= 0 or quantity <= 0:
        raise ValueError(f"invalid price or quantity {price} x {quantity}")
    symbol = str(item.get("s", market.symbol)).upper()
    if symbol != market.symbol:
        raise ValueError(f"unexpected symbol {symbol!r}")
    return trade_id, Trade(
        event_time=datetime.fromtimestamp(int(item["T"]) / 1000, timezone.utc),
        received_at=received_at,
        exchange=market.exchange,
        symbol=symbol,
        price=price,
        quantity=quantity,
        quote_quantity=price * quantity,
        # buyer-is-maker => the seller was the aggressor.
        aggressor_side="SELL" if maker else "BUY",
        buyer_is_maker=maker,
        raw_payload=orjson.dumps(item).decode(),
    )


class BinanceFeed:
    def __init__(self, storage: Storage, market: Market):
        self.storage = storage
        self.market = market
        self.http: aiohttp.ClientSession | None = None
        # Highest aggregate ID stored. Live IDs at or below it are duplicates; a jump above
        # it queues the missing range for backfill. Backfill ranges always lie below it.
        self.last_id: int | None = None
        self.backfill_ranges: deque[tuple[int, int]] = deque()
        self.backfill_wakeup = asyncio.Event()
        self.tasks: list[asyncio.Task] = []
        self.tick_verified: bool | None = None
        self.exchange_tick: str | None = None
        self.last_error: str | None = None
        self.trades_connected = False
        self.book_connected = False
        self.connects = 0
        self.disconnects = 0
        self.received = 0
        self.accepted = 0
        self.rejected = 0
        self.duplicates = 0
        self.gaps_detected = 0
        self.backfilled = 0
        self.backfill_missing_ids = 0
        self.backfill_errors = 0
        self.last_message_at: datetime | None = None
        self.last_trade_time: datetime | None = None
        self.books_received = 0
        self.books_accepted = 0
        self.books_rejected = 0
        self.books_out_of_order = 0
        self.last_book_time: datetime | None = None

    # -- trades -----------------------------------------------------------------------

    async def handle_trade(self, item: object) -> None:
        """One live aggTrade event."""
        self.received += 1
        self.last_message_at = datetime.now(timezone.utc)
        try:
            if not isinstance(item, dict):
                raise ValueError("not an object")
            trade_id, trade = parse_agg_trade(item, self.market, self.last_message_at)
        except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
            self._reject(item, f"unparseable trade: {exc!r}")
            return
        if self.last_id is not None:
            if trade_id <= self.last_id:
                self.duplicates += 1
                return
            if trade_id > self.last_id + 1:
                self.gaps_detected += 1
                self.queue_backfill(self.last_id + 1, trade_id - 1)
        await self.storage.save_trade(trade)
        self.last_id = trade_id
        self.accepted += 1
        self.last_trade_time = trade.event_time

    def queue_backfill(self, first_id: int, last_id: int) -> None:
        logger.warning("Binance trade IDs %d..%d missing (%d); queued for backfill", first_id, last_id, last_id - first_id + 1)
        self.backfill_ranges.append((first_id, last_id))
        self.backfill_wakeup.set()

    async def fetch_agg_trades(self, **parameters: object) -> list[dict]:
        """One page of /fapi/v1/aggTrades; waits and retries on rate limits."""
        assert self.http is not None
        query = {"symbol": self.market.symbol, "limit": REST_PAGE, **parameters}
        while True:
            async with self.http.get(f"{settings.binance_rest_url}/fapi/v1/aggTrades", params=query) as response:
                if response.status in (418, 429):
                    wait = int(response.headers.get("Retry-After", "60"))
                    logger.warning("Binance REST rate limited (HTTP %d); waiting %ds", response.status, wait)
                    await asyncio.sleep(wait)
                    continue
                response.raise_for_status()
                return await response.json(loads=orjson.loads)

    async def backfill(self, first_id: int, last_id: int) -> None:
        """Store aggregate trades first_id..last_id (inclusive) from REST, in ID order."""
        cursor = first_id
        while cursor <= last_id:
            page = await self.fetch_agg_trades(fromId=cursor)
            received_at = datetime.now(timezone.utc)
            if not page:
                break
            for item in page:
                trade_id = int(item["a"])
                if trade_id > last_id:
                    break
                if trade_id < cursor:
                    continue
                # IDs the endpoint skips are reported, never invented.
                self.backfill_missing_ids += trade_id - cursor
                try:
                    _, trade = parse_agg_trade(item, self.market, received_at)
                except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
                    self._reject(item, f"unparseable backfill trade: {exc!r}")
                else:
                    await self.storage.save_trade(trade, live=False)
                    self.backfilled += 1
                cursor = trade_id + 1
            if int(page[-1]["a"]) >= last_id:
                break
            await asyncio.sleep(REST_PAUSE_SECONDS)
        if cursor <= last_id:
            self.backfill_missing_ids += last_id - cursor + 1
        logger.info("Binance backfill %d..%d done (%d stored so far)", first_id, last_id, self.backfilled)

    async def _backfill_worker(self) -> None:
        while True:
            await self.backfill_wakeup.wait()
            self.backfill_wakeup.clear()
            while self.backfill_ranges:
                first_id, last_id = self.backfill_ranges[0]
                try:
                    await self.backfill(first_id, last_id)
                    self.backfill_ranges.popleft()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    self.backfill_errors += 1
                    self.last_error = f"backfill error: {exc}"
                    logger.exception("Binance backfill of %d..%d failed; retrying in 10s", first_id, last_id)
                    await asyncio.sleep(10)

    def _stored_resume_point(self) -> tuple[int | None, datetime | None]:
        """Highest stored aggregate ID within the backfill horizon, and its trade time."""
        client = self.storage.ch
        row = client.query(
            """
            SELECT max(JSONExtractUInt(raw_payload, 'a')), max(event_time), count()
            FROM trades
            WHERE exchange = {exchange:String} AND symbol = {symbol:String}
              AND event_time >= now64(3) - toIntervalHour({hours:UInt32})
            """,
            parameters={"exchange": self.market.exchange, "symbol": self.market.symbol, "hours": settings.binance_backfill_max_hours},
        ).result_rows[0]
        if not row[2]:
            return None, None
        return int(row[0]), row[1]

    async def resume(self) -> None:
        """Continue from the last stored trade so a restart leaves no gap (within the horizon)."""
        last_id, last_time = await asyncio.to_thread(self._stored_resume_point)
        if last_id is not None:
            self.last_id = last_id
            logger.info("Binance resuming after stored aggregate trade %d (%s)", last_id, last_time)

    # -- order book -------------------------------------------------------------------

    async def handle_book(self, message: object) -> None:
        """One partial book (top N levels per side); each replaces the previous one."""
        self.last_message_at = datetime.now(timezone.utc)
        self.books_received += 1
        try:
            if not isinstance(message, dict):
                raise ValueError("not an object")
            event_time = datetime.fromtimestamp(int(message.get("T", message["E"])) / 1000, timezone.utc)
            symbol = str(message["s"]).upper()
            bids = tuple((Decimal(str(price)), Decimal(str(quantity))) for price, quantity in message["b"])
            asks = tuple((Decimal(str(price)), Decimal(str(quantity))) for price, quantity in message["a"])
        except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
            self._reject_book(message, f"unparseable book: {exc!r}")
            return
        if symbol != self.market.symbol:
            self._reject_book(message, f"unexpected symbol {symbol!r}")
            return
        problem = book_problem(bids, asks)
        if problem:
            self._reject_book(message, problem)
            return
        if self.last_book_time is not None and event_time < self.last_book_time:
            self.books_out_of_order += 1
            return
        await self.storage.save_book(
            OrderBookSnapshot(
                event_time=event_time,
                received_at=self.last_message_at,
                exchange=self.market.exchange,
                symbol=symbol,
                bids=bids,
                asks=asks,
                raw_payload=orjson.dumps(message).decode(),
            )
        )
        self.books_accepted += 1
        self.last_book_time = event_time

    # -- connections ------------------------------------------------------------------

    async def verify_tick(self) -> None:
        assert self.http is not None
        try:
            async with self.http.get(f"{settings.binance_rest_url}/fapi/v1/exchangeInfo", params={"symbol": self.market.symbol}) as response:
                response.raise_for_status()
                info = await response.json(loads=orjson.loads)
            symbol = next(item for item in info["symbols"] if item["symbol"] == self.market.symbol)
            tick = next(item["tickSize"] for item in symbol["filters"] if item["filterType"] == "PRICE_FILTER")
            self.exchange_tick = tick
            self.tick_verified = Decimal(tick) == self.market.price_tick
            if not self.tick_verified:
                logger.error("Binance %s tick is %s but BINANCE_PRICE_TICK is %s", self.market.symbol, tick, self.market.price_tick)
        except Exception as exc:
            self.last_error = f"exchangeInfo failed: {exc}"
            logger.exception("Could not verify the Binance price tick")

    async def _stream(self, url: str, kind: str) -> None:
        delay = 1
        while True:
            try:
                assert self.http is not None
                async with self.http.ws_connect(url, heartbeat=None, receive_timeout=STALE_SECONDS) as socket:
                    self.connects += 1
                    delay = 1
                    setattr(self, f"{kind}_connected", True)
                    logger.info("Binance %s stream connected", kind)
                    async for message in socket:
                        if message.type != aiohttp.WSMsgType.TEXT:
                            continue
                        envelope = orjson.loads(message.data)
                        payload = envelope.get("data", envelope) if isinstance(envelope, dict) else envelope
                        if kind == "trades":
                            await self.handle_trade(payload)
                        else:
                            await self.handle_book(payload)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.last_error = f"{kind} stream: {exc!r}"
                logger.warning("Binance %s stream failed: %r", kind, exc)
            if getattr(self, f"{kind}_connected"):
                self.disconnects += 1
            setattr(self, f"{kind}_connected", False)
            await asyncio.sleep(delay)
            delay = min(delay * 2, MAX_RECONNECT_DELAY)

    async def run(self) -> None:
        symbol = self.market.symbol.lower()
        self.http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30))
        await self.verify_tick()
        try:
            await self.resume()
        except Exception as exc:
            self.last_error = f"resume failed: {exc}"
            logger.exception("Could not read the last stored Binance trade; starting without backfill")
        self.tasks = [
            asyncio.create_task(self._backfill_worker()),
            asyncio.create_task(self._stream(f"{settings.binance_trades_ws_url}?streams={symbol}@aggTrade", "trades")),
            asyncio.create_task(
                self._stream(f"{settings.binance_book_ws_url}?streams={symbol}@depth{settings.binance_book_levels}@{settings.binance_book_ms}ms", "book")
            ),
        ]
        try:
            await asyncio.gather(*self.tasks)
        finally:
            for task in self.tasks:
                task.cancel()
            await asyncio.gather(*self.tasks, return_exceptions=True)

    async def stop(self) -> None:
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        if self.http is not None:
            await self.http.close()

    # -- reporting --------------------------------------------------------------------

    def _reject(self, item: object, reason: str) -> None:
        self.rejected += 1
        self.last_error = reason
        if self.rejected == 1 or self.rejected % 100 == 0:
            logger.warning("Rejected Binance trade (%d so far): %s | %.300r", self.rejected, reason, item)

    def _reject_book(self, message: object, reason: str) -> None:
        self.books_rejected += 1
        self.last_error = reason
        if self.books_rejected == 1 or self.books_rejected % 100 == 0:
            logger.warning("Rejected Binance book (%d so far): %s | %.300r", self.books_rejected, reason, message)

    def status(self) -> dict[str, object]:
        return {
            "connected": self.trades_connected and self.book_connected,
            "trades_connected": self.trades_connected,
            "book_connected": self.book_connected,
            "connects": self.connects,
            "disconnects": self.disconnects,
            "received": self.received,
            "accepted": self.accepted,
            "rejected": self.rejected,
            "duplicates": self.duplicates,
            "last_trade_id": self.last_id,
            "gaps_detected": self.gaps_detected,
            "backfilled": self.backfilled,
            "backfill_pending_ranges": len(self.backfill_ranges),
            "backfill_missing_ids": self.backfill_missing_ids,
            "backfill_errors": self.backfill_errors,
            "price_tick_verified": self.tick_verified,
            "exchange_price_tick": self.exchange_tick,
            "last_message_at": self.last_message_at.isoformat() if self.last_message_at else None,
            "last_trade_time": self.last_trade_time.isoformat() if self.last_trade_time else None,
            "last_error": self.last_error,
            "orderbook": {
                "received": self.books_received,
                "accepted": self.books_accepted,
                "rejected": self.books_rejected,
                "out_of_order": self.books_out_of_order,
                "last_book_time": self.last_book_time.isoformat() if self.last_book_time else None,
            },
        }
