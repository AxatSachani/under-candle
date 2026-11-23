"""Binance USD-M futures public market data: aggregate trades and partial order books.

Every aggregate trade carries a sequential ID (`a`). A jump in IDs is an
exact gap, and the missing range is re-fetched from the public REST endpoint
/fapi/v1/aggTrades by ID, so trades missed during a reconnect (or while the backend was
down, up to `binance_backfill_max_hours`) are recovered without duplicates. The order book is kept locally at full depth: a REST snapshot (1000 levels per side) plus
the diff stream (depth@100ms), with Binance's sequence checks (see providers/orderbook.py);
a missed update triggers a fresh snapshot. Every BINANCE_BOOK_MS it emits the exact top
levels (stored, as before), rows grouped for every display row size (published live), and
every BINANCE_DEPTH_STORE_SECONDS the whole book in $1 rows (stored for the heatmap). Order
books have no history endpoint: books missed while offline stay missing.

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
from ..footprint import supported_aggregations
from ..markets import Market
from ..models import OrderBookSnapshot, Trade
from ..storage import Storage
from .binance_derivatives import BinanceDerivatives
from .orderbook import UNIT, BookGap, LocalOrderBook
from .icebergs import IcebergDetector
from .pulled_walls import PulledWallDetector
from .validation import book_problem

logger = logging.getLogger("binance.feed")

REST_PAGE = 1000
# aggTrades costs 20 weight; ~100 calls a minute stays well under the 2400/min IP limit.
REST_PAUSE_SECONDS = 0.6
# Binance streams BTCUSDT trades many times a second; this long a silence means a dead socket.
STALE_SECONDS = 60
MAX_RECONNECT_DELAY = 30
DEPTH_SNAPSHOT_LIMIT = 1000
# Rows per side in each live grouped book (row size x rows covers the visible ladder).
LIVE_BOOK_ROWS = 80
STORED_DEPTH_ROW = UNIT  # $1 rows
# Pulled-wall detection needs every trade: with no trade message for this long (BTC and ETH
# trade many times a second), fills may be missing, so the detector starts over.
WALL_TRADES_FRESH_SECONDS = 3.0


def _amount(units: int) -> Decimal:
    return Decimal(units).scaleb(-8)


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
        trade_id=trade_id,
    )


class BinanceFeed:
    def __init__(self, storage: Storage, market: Market):
        self.storage = storage
        self.market = market
        self.http: aiohttp.ClientSession | None = None
        # Live trades go to Redis and the trade listeners (alerts). A reference feed (spot) only stores.
        self.publish_live = True
        self.derivatives = BinanceDerivatives(storage, market, lambda: self.http)
        self.derivatives_connected = False
        # Highest aggregate ID stored. Live IDs at or below it are duplicates; a jump above
        # it queues the missing range for backfill. Backfill ranges always lie below it.
        self.last_id: int | None = None
        self.backfill_ranges: deque[tuple[int, int]] = deque()
        self.backfill_cursor = 0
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
        # When the last trade message arrived (last_message_at also counts depth messages).
        self.last_trade_message_at: datetime | None = None
        self.books_received = 0
        self.books_accepted = 0
        self.books_rejected = 0
        self.books_out_of_order = 0
        self.last_book_time: datetime | None = None
        self.book = LocalOrderBook()
        self.book_buffer: deque[dict] = deque(maxlen=20_000)
        self.book_resync = asyncio.Event()
        self.book_changed = False
        self.book_resyncs = 0
        self.book_stale_events = 0
        self.book_snapshots = 0
        self.last_depth_store = 0.0
        self.row_sizes = [(size, int(size * UNIT)) for size in supported_aggregations(market.price_tick)]
        # Large orders pulled as price approached them (providers/pulled_walls.py). None for a
        # feed without an order book.
        self.wall_detector: PulledWallDetector | None = PulledWallDetector(int(market.price_tick * UNIT))
        # Fills beyond what the book showed (providers/icebergs.py). None without an order book.
        self.iceberg_detector: IcebergDetector | None = IcebergDetector()

    # -- trades -----------------------------------------------------------------------

    async def handle_trade(self, item: object) -> None:
        """One live aggTrade event."""
        self.received += 1
        self.last_message_at = datetime.now(timezone.utc)
        self.last_trade_message_at = self.last_message_at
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
                for detector in self._book_detectors():
                    detector.reset()  # the missing trades may have filled a wall or a level
        if self.wall_detector is not None:
            self.wall_detector.on_trade(int(trade.price * UNIT), int(trade.quantity * UNIT), trade.aggressor_side)
        if self.iceberg_detector is not None:
            self.iceberg_detector.on_trade(int(trade.event_time.timestamp() * 1000), int(trade.price * UNIT), int(trade.quantity * UNIT), trade.aggressor_side)
        await self.storage.save_trade(trade, live=self.publish_live)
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
        """Store aggregate trades first_id..last_id (inclusive) from REST, in ID order. Once they
        are in ClickHouse, live clients are told which span of history changed."""
        cursor = first_id
        # The next ID to store. The worker resumes a failed backfill from here: restarting at
        # first_id stored every page it already had again (duplicates after each failed attempt,
        # seen on 2026-11-10 and 2026-11-20..22 when the host slept mid-backfill).
        self.backfill_cursor = cursor
        first_time: datetime | None = None
        last_time: datetime | None = None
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
                    first_time = trade.event_time if first_time is None else min(first_time, trade.event_time)
                    last_time = trade.event_time if last_time is None else max(last_time, trade.event_time)
                cursor = trade_id + 1
                self.backfill_cursor = cursor
            if int(page[-1]["a"]) >= last_id:
                break
            await asyncio.sleep(REST_PAUSE_SECONDS)
        if cursor <= last_id:
            self.backfill_missing_ids += last_id - cursor + 1
        logger.info("Binance backfill %d..%d done (%d stored so far)", first_id, last_id, self.backfilled)
        if first_time is not None and last_time is not None:
            await self._announce_changed(first_time, last_time)

    async def _announce_changed(self, first_time: datetime, last_time: datetime) -> None:
        # Announced only after the rows are stored, so a chart that reloads on it sees them.
        if not await self.storage.wait_trades_stored(self.storage.trades_mark()):
            logger.warning("Backfilled trades not stored within a minute; charts reload on their next resync")
            return
        await self.storage.publish_data_changed(*self.announce_as, first_time, last_time, "backfill")

    @property
    def announce_as(self) -> tuple[str, str]:
        """The market whose charts a backfill changes (a reference feed announces its perpetual's)."""
        return self.market.exchange, self.market.symbol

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
                    # Trades before the cursor are already queued for storage: retry only the rest.
                    resume_at = max(first_id, self.backfill_cursor)
                    if resume_at > last_id:
                        self.backfill_ranges.popleft()
                        logger.exception("Binance backfill of %d..%d failed after storing every trade", first_id, last_id)
                        continue
                    self.backfill_ranges[0] = (resume_at, last_id)
                    logger.exception("Binance backfill of %d..%d failed; retrying %d..%d in 10s", first_id, last_id, resume_at, last_id)
                    await asyncio.sleep(10)

    def _stored_resume_point(self) -> tuple[int | None, datetime | None]:
        """Highest stored aggregate ID within the backfill horizon, and its trade time."""
        client = self.storage.ch
        row = client.query(
            """
            SELECT max(agg_trade_id), max(event_time), count()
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

    async def handle_depth(self, event: object) -> None:
        """One diff event of the full-depth book (depthUpdate)."""
        self.last_message_at = datetime.now(timezone.utc)
        self.books_received += 1
        if not isinstance(event, dict) or event.get("e") != "depthUpdate":
            self._reject_book(event, "not a depthUpdate event")
            return
        if str(event.get("s", "")).upper() != self.market.symbol:
            self._reject_book(event, f"unexpected symbol {event.get('s')!r}")
            return
        if self.book.last_update_id is None:
            # Waiting for a snapshot: keep events to replay on top of it.
            self.book_buffer.append(event)
            return
        changes: list[tuple[str, int, int, int]] | None = [] if self.iceberg_detector is not None else None
        try:
            if self.book.apply(event, changes):
                self.books_accepted += 1
                self.book_changed = True
                if self.iceberg_detector is not None:
                    self.iceberg_detector.on_depth(self.book.event_time_ms, changes)
            else:
                self.book_stale_events += 1
        except BookGap as exc:
            self._resync(f"{exc}", event)
        except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
            self._reject_book(event, f"unparseable depth event: {exc!r}")
            self._resync("unparseable event", None)

    def _resync(self, reason: str, event: dict | None) -> None:
        self.book_resyncs += 1
        logger.warning("Binance book out of sync (%s); rebuilding from a snapshot", reason)
        self.book.last_update_id = None
        self.book.synced = False
        self.book_buffer.clear()
        for detector in self._book_detectors():
            detector.reset()
        if event is not None:
            self.book_buffer.append(event)
        self.book_resync.set()

    async def fetch_depth_snapshot(self) -> dict:
        assert self.http is not None
        while True:
            async with self.http.get(
                f"{settings.binance_rest_url}/fapi/v1/depth", params={"symbol": self.market.symbol, "limit": DEPTH_SNAPSHOT_LIMIT}
            ) as response:
                if response.status in (418, 429):
                    wait = int(response.headers.get("Retry-After", "60"))
                    logger.warning("Binance depth snapshot rate limited (HTTP %d); waiting %ds", response.status, wait)
                    await asyncio.sleep(wait)
                    continue
                response.raise_for_status()
                return await response.json(loads=orjson.loads)

    def load_snapshot(self, snapshot: dict) -> None:
        """Load a REST snapshot and replay the buffered events on top of it."""
        self.book.load_snapshot(int(snapshot["lastUpdateId"]), snapshot["bids"], snapshot["asks"])
        self.book_snapshots += 1
        buffered, self.book_buffer = list(self.book_buffer), deque(maxlen=self.book_buffer.maxlen)
        for event in buffered:
            if self.book.last_update_id is None:  # a gap in the buffer itself
                self.book_buffer.append(event)
                continue
            try:
                if self.book.apply(event):
                    self.books_accepted += 1
                    self.book_changed = True
                else:
                    self.book_stale_events += 1
            except BookGap as exc:
                self._resync(f"{exc} (replaying buffer)", event)

    async def _book_sync_worker(self) -> None:
        while True:
            await self.book_resync.wait()
            self.book_resync.clear()
            try:
                self.load_snapshot(await self.fetch_depth_snapshot())
                logger.info("Binance local book loaded (update %s, %d bid / %d ask levels)", self.book.last_update_id, len(self.book.bids), len(self.book.asks))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.last_error = f"depth snapshot failed: {exc!r}"
                logger.exception("Binance depth snapshot failed; retrying in 5s")
                await asyncio.sleep(5)
                self.book_resync.set()

    async def emit_book(self, *, store_depth: bool) -> None:
        """Emit the current book: exact top levels (stored), grouped live rows, and (when
        due) the whole book in $1 rows (stored)."""
        if not self.book.synced or not self.book_changed:
            return
        self.book_changed = False
        self.book.trim(DEPTH_SNAPSHOT_LIMIT)
        event_time = datetime.fromtimestamp(self.book.event_time_ms / 1000, timezone.utc)
        received = datetime.now(timezone.utc)
        bids, asks = self.book.top(settings.binance_book_levels)
        top_bids = tuple((_amount(price), _amount(quantity)) for price, quantity in bids)
        top_asks = tuple((_amount(price), _amount(quantity)) for price, quantity in asks)
        problem = book_problem(top_bids, top_asks)
        if problem:
            self._reject_book(None, problem)
            self._resync(problem, None)
            return
        if self.last_book_time is not None and event_time < self.last_book_time:
            self.books_out_of_order += 1
            return
        self.last_book_time = event_time
        await self.storage.save_book(OrderBookSnapshot(
            event_time=event_time, received_at=received, exchange=self.market.exchange, symbol=self.market.symbol,
            bids=top_bids, asks=top_asks, raw_payload=orjson.dumps({"source": "local_book", "u": self.book.last_update_id}).decode(),
        ))
        for label, row_units in self.row_sizes:
            row_bids, row_asks = self.book.grouped(row_units, LIVE_BOOK_ROWS)
            await self.storage.publish_book_rows(self.market.exchange, self.market.symbol, label, {
                "type": "book_rows", "exchange": self.market.exchange, "symbol": self.market.symbol,
                "row_size": format(label.normalize(), "f"), "event_time": event_time.isoformat(),
                "source": f"full depth (top {DEPTH_SNAPSHOT_LIMIT} levels per side)",
                "bids": [[str(_amount(price)), str(_amount(quantity))] for price, quantity in row_bids],
                "asks": [[str(_amount(price)), str(_amount(quantity))] for price, quantity in row_asks],
            })
        await self._detect_walls()
        if store_depth:
            depth_bids, depth_asks = self.book.grouped(STORED_DEPTH_ROW, 1_000_000)
            await self.storage.save_depth([
                event_time, received, self.market.exchange, self.market.symbol,
                [_amount(price) for price, _ in depth_bids], [_amount(quantity) for _, quantity in depth_bids],
                [_amount(price) for price, _ in depth_asks], [_amount(quantity) for _, quantity in depth_asks],
            ])

    def _book_detectors(self) -> list[PulledWallDetector | IcebergDetector]:
        return [detector for detector in (self.wall_detector, self.iceberg_detector) if detector is not None]

    async def _detect_walls(self) -> None:
        """Pulled walls and iceberg candidates from the book just emitted."""
        if not self._book_detectors():
            return
        quiet = self.last_trade_message_at is None or (datetime.now(timezone.utc) - self.last_trade_message_at).total_seconds() > WALL_TRADES_FRESH_SECONDS
        if not self.trades_connected or quiet or not self.book.bids or not self.book.asks:
            if self.wall_detector is not None and self.wall_detector.walls:
                self.wall_detector.reset()
            if self.iceberg_detector is not None and (self.iceberg_detector.episodes or self.iceberg_detector.pending):
                self.iceberg_detector.reset()
            return
        detector = self.wall_detector
        if detector is not None:
            bids, asks = self.book.grouped(detector.row_units, 1_000_000)
            for event in detector.on_book(self.book.event_time_ms, dict(bids), dict(asks), min(self.book.bids), max(self.book.asks)):
                await self.storage.save_pulled_wall(self.market.exchange, self.market.symbol, event)
        if self.iceberg_detector is not None:
            best_bid, best_ask = self.book.best()
            for candidate in self.iceberg_detector.on_book(self.book.bids, self.book.asks, best_bid, best_ask):
                await self.storage.save_iceberg_candidate(self.market.exchange, self.market.symbol, candidate)

    async def _book_emitter(self) -> None:
        interval = settings.binance_book_ms / 1000
        while True:
            await asyncio.sleep(interval)
            try:
                now = asyncio.get_running_loop().time()
                due = now - self.last_depth_store >= settings.binance_depth_store_seconds
                if due and self.book.synced:
                    self.last_depth_store = now
                await self.emit_book(store_depth=due and self.book.synced)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.last_error = f"book emit failed: {exc!r}"
                logger.exception("Emitting the Binance book failed")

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
                    if kind == "book":
                        # A new connection starts a new diff sequence: rebuild from a snapshot.
                        self._resync("stream (re)connected", None)
                    async for message in socket:
                        if message.type != aiohttp.WSMsgType.TEXT:
                            continue
                        envelope = orjson.loads(message.data)
                        payload = envelope.get("data", envelope) if isinstance(envelope, dict) else envelope
                        if kind == "trades":
                            await self.handle_trade(payload)
                        elif kind == "derivatives":
                            await self.derivatives.handle(payload)
                        else:
                            await self.handle_depth(payload)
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
            asyncio.create_task(self._book_sync_worker()),
            asyncio.create_task(self._book_emitter()),
            asyncio.create_task(self._stream(f"{settings.binance_book_ws_url}?streams={symbol}@depth@100ms", "book")),
        ]
        if settings.binance_derivatives_enabled:
            # Liquidations and mark price/funding on their own connection (the market endpoint
            # serves both); open interest and funding settlements over REST.
            self.tasks += [
                asyncio.create_task(self._stream(f"{settings.binance_trades_ws_url}?streams={symbol}@forceOrder/{symbol}@markPrice@1s", "derivatives")),
                asyncio.create_task(self.derivatives.open_interest_loop()),
                asyncio.create_task(self.derivatives.funding_loop()),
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
            "derivatives_connected": self.derivatives_connected,
            "derivatives": self.derivatives.status(),
            "pulled_walls": {
                "watching": len(self.wall_detector.walls), "detected": self.wall_detector.detected, "resets": self.wall_detector.resets,
            } if self.wall_detector is not None else None,
            "iceberg_candidates": {
                "open": len(self.iceberg_detector.episodes), "held_trades": len(self.iceberg_detector.pending),
                "recorded": self.iceberg_detector.detected, "resets": self.iceberg_detector.resets,
            } if self.iceberg_detector is not None else None,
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
                "synced": self.book.synced,
                "last_update_id": self.book.last_update_id,
                "bid_levels": len(self.book.bids),
                "ask_levels": len(self.book.asks),
                "snapshots_loaded": self.book_snapshots,
                "resyncs": self.book_resyncs,
                "stale_events": self.book_stale_events,
            },
        }
