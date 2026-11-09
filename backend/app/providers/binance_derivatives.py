"""Derivatives data for one Binance USD-M market, recorded beside its trades and order book.

- **Liquidations** from the <symbol>@forceOrder stream. Binance pushes at most one liquidation per
  symbol per second (the latest in each 1000 ms window) and offers no history of them, so the
  recorded totals are a lower bound and a time the recorder was down stays empty.
- **Mark price, index price and funding rate** from <symbol>@markPrice@1s.
- **Open interest**, which has no stream: polled every OPEN_INTEREST_POLL_SECONDS, plus 5-minute
  history for the last 30 days (all Binance keeps) imported when the recorder starts, from where
  the stored history ends.
- **Funding settlements** (every 8 h on most symbols), imported at start and re-checked every
  FUNDING_POLL_SECONDS.

Both streams arrive on one connection (BinanceFeed._stream, kind "derivatives"), separate from
the trade stream, so its reconnects never touch the trade feed's gap and backfill logic.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

import aiohttp
import orjson

from ..config import settings
from ..markets import Market
from ..models import Liquidation, MarkPrice
from ..storage import Storage

logger = logging.getLogger("binance.derivatives")

OPEN_INTEREST_POLL_SECONDS = 10
# Binance serves open interest history for the last 30 days only; start a little inside it.
OPEN_INTEREST_HISTORY = timedelta(days=29, hours=23)
OPEN_INTEREST_PERIOD = timedelta(minutes=5)
OPEN_INTEREST_PAGE = 500
FUNDING_POLL_SECONDS = 600
FUNDING_HISTORY = timedelta(days=90)
FUNDING_PAGE = 1000
REST_PAUSE_SECONDS = 0.2
RETRY_SECONDS = 30


def _ms(value: object) -> datetime:
    return datetime.fromtimestamp(int(value) / 1000, timezone.utc)  # type: ignore[arg-type]


def _decimal(value: object) -> Decimal:
    number = Decimal(str(value))
    if not number.is_finite():
        raise ValueError(f"not a finite number: {value!r}")
    return number


def parse_liquidation(event: dict, market: Market, received_at: datetime) -> Liquidation:
    """A forceOrder event. Raises on anything malformed or for another symbol."""
    order = event["o"]
    if str(order["s"]).upper() != market.symbol:
        raise ValueError(f"unexpected symbol {order['s']!r}")
    side = order["S"]
    if side not in ("BUY", "SELL"):
        raise ValueError(f"unexpected side {side!r}")
    quantity = _decimal(order["z"])  # filled so far (all of it when FILLED)
    price = _decimal(order["p"])
    average = _decimal(order.get("ap") or 0)
    if quantity <= 0 or price <= 0 or average < 0:
        raise ValueError("non-positive price or quantity")
    return Liquidation(
        event_time=_ms(order["T"]), received_at=received_at, exchange=market.exchange, symbol=market.symbol, side=side,
        price=price, avg_price=average or price, quantity=quantity, status=str(order.get("X", "")), raw_payload=orjson.dumps(event).decode(),
    )


def parse_mark(event: dict, market: Market) -> MarkPrice:
    """A markPriceUpdate event. Raises on anything malformed or for another symbol."""
    if str(event["s"]).upper() != market.symbol:
        raise ValueError(f"unexpected symbol {event['s']!r}")
    mark, index = _decimal(event["p"]), _decimal(event["i"])
    if mark <= 0 or index <= 0:
        raise ValueError("non-positive mark or index price")
    return MarkPrice(
        event_time=_ms(event["E"]), exchange=market.exchange, symbol=market.symbol, mark_price=mark, index_price=index,
        funding_rate=_decimal(event["r"]), next_funding_time=_ms(event["T"]),
    )


class BinanceDerivatives:
    def __init__(self, storage: Storage, market: Market, http: Callable[[], aiohttp.ClientSession | None]):
        self.storage = storage
        self.market = market
        self._http = http
        self.liquidations = 0
        self.marks = 0
        self.rejected = 0
        self.open_interest_polls = 0
        self.open_interest_imported = 0
        self.funding_imported = 0
        self.rest_errors = 0
        self.last_error: str | None = None
        self.last_liquidation_at: datetime | None = None
        self.latest_mark: MarkPrice | None = None
        self.open_interest: tuple[datetime, Decimal] | None = None

    # -- stream ------------------------------------------------------------------------

    async def handle(self, event: object) -> None:
        kind = event.get("e") if isinstance(event, dict) else None
        try:
            if kind == "forceOrder":
                liquidation = parse_liquidation(event, self.market, datetime.now(timezone.utc))  # type: ignore[arg-type]
                self.liquidations += 1
                self.last_liquidation_at = liquidation.event_time
                await self.storage.save_liquidation(liquidation)
            elif kind == "markPriceUpdate":
                mark = parse_mark(event, self.market)  # type: ignore[arg-type]
                self.marks += 1
                self.latest_mark = mark
                await self.storage.save_mark(mark, self.live_message(mark))
            else:
                raise ValueError(f"unexpected event {kind!r}")
        except (KeyError, TypeError, ValueError, ArithmeticError, InvalidOperation) as exc:
            self.rejected += 1
            if self.rejected == 1 or self.rejected % 100 == 0:
                logger.warning("Rejected Binance derivatives event (%d so far): %s | %.300r", self.rejected, exc, event)

    def live_message(self, mark: MarkPrice) -> dict[str, object]:
        """What deriv:<exchange>:<symbol> carries: the newest mark, index, funding and open interest."""
        interest = self.open_interest
        return {
            "type": "derivatives", "exchange": mark.exchange, "symbol": mark.symbol, "event_time": mark.event_time.isoformat(),
            "mark_price": str(mark.mark_price), "index_price": str(mark.index_price), "funding_rate": str(mark.funding_rate),
            "next_funding_time": mark.next_funding_time.isoformat(),
            "open_interest": str(interest[1]) if interest else None, "open_interest_time": interest[0].isoformat() if interest else None,
        }

    # -- REST --------------------------------------------------------------------------

    async def _get(self, path: str, parameters: dict[str, object]) -> object:
        """GET a Binance REST endpoint; waits and retries on rate limits."""
        while True:
            http = self._http()
            if http is None:
                raise RuntimeError("no HTTP session")
            async with http.get(f"{settings.binance_rest_url}{path}", params={key: str(value) for key, value in parameters.items()}) as response:
                if response.status in (418, 429):
                    wait = int(response.headers.get("Retry-After", "60"))
                    logger.warning("Binance REST rate limited (HTTP %d) on %s; waiting %ds", response.status, path, wait)
                    await asyncio.sleep(wait)
                    continue
                response.raise_for_status()
                return await response.json(loads=orjson.loads)

    def _stored_last(self, table: str, condition: str = "") -> datetime | None:
        row = self.storage.ch.query(
            f"SELECT max(event_time), count() FROM {table} WHERE exchange = {{exchange:String}} AND symbol = {{symbol:String}} {condition}",
            parameters={"exchange": self.market.exchange, "symbol": self.market.symbol},
        ).result_rows[0]
        return row[0].replace(tzinfo=timezone.utc) if row[1] else None

    async def import_open_interest_history(self) -> None:
        """5-minute open interest from where the stored history ends (at most 30 days back)."""
        now = datetime.now(timezone.utc)
        last = await asyncio.to_thread(self._stored_last, "open_interest", "AND source = 'history'")
        cursor = max(now - OPEN_INTEREST_HISTORY, (last + OPEN_INTEREST_PERIOD) if last else now - OPEN_INTEREST_HISTORY)
        while cursor < now - OPEN_INTEREST_PERIOD:
            until = min(cursor + OPEN_INTEREST_PERIOD * OPEN_INTEREST_PAGE, now)
            page = await self._get("/futures/data/openInterestHist", {
                "symbol": self.market.symbol, "period": "5m", "limit": OPEN_INTEREST_PAGE,
                "startTime": int(cursor.timestamp() * 1000), "endTime": int(until.timestamp() * 1000),
            })
            rows = [(_ms(item["timestamp"]), _decimal(item["sumOpenInterest"])) for item in page] if isinstance(page, list) else []
            await self.storage.save_open_interest(self.market.exchange, self.market.symbol, rows, "history")
            self.open_interest_imported += len(rows)
            cursor = max(until, rows[-1][0] + OPEN_INTEREST_PERIOD) if rows else until
            await asyncio.sleep(REST_PAUSE_SECONDS)

    async def open_interest_loop(self) -> None:
        while True:
            try:
                await self.import_open_interest_history()
                break
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._rest_failed("open interest history", exc)
                await asyncio.sleep(RETRY_SECONDS)
        while True:
            try:
                body = await self._get("/fapi/v1/openInterest", {"symbol": self.market.symbol})
                value = (_ms(body["time"]), _decimal(body["openInterest"]))  # type: ignore[index]
                self.open_interest = value
                self.open_interest_polls += 1
                await self.storage.save_open_interest(self.market.exchange, self.market.symbol, [value], "live")
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._rest_failed("open interest", exc)
            await asyncio.sleep(OPEN_INTEREST_POLL_SECONDS)

    async def import_funding(self) -> None:
        """Funding settlements since the newest stored one (at most FUNDING_HISTORY back)."""
        now = datetime.now(timezone.utc)
        last = await asyncio.to_thread(self._stored_last, "funding_settlements")
        cursor = (last + timedelta(milliseconds=1)) if last else now - FUNDING_HISTORY
        while cursor < now:
            page = await self._get("/fapi/v1/fundingRate", {"symbol": self.market.symbol, "startTime": int(cursor.timestamp() * 1000), "limit": FUNDING_PAGE})
            rows = [
                (_ms(item["fundingTime"]), _decimal(item["fundingRate"]), _decimal(item.get("markPrice") or 0))
                for item in page
            ] if isinstance(page, list) else []
            await self.storage.save_funding(self.market.exchange, self.market.symbol, rows)
            self.funding_imported += len(rows)
            if len(rows) < FUNDING_PAGE:
                break
            cursor = rows[-1][0] + timedelta(milliseconds=1)
            await asyncio.sleep(REST_PAUSE_SECONDS)

    async def funding_loop(self) -> None:
        while True:
            try:
                await self.import_funding()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._rest_failed("funding history", exc)
            await asyncio.sleep(FUNDING_POLL_SECONDS)

    def _rest_failed(self, what: str, exc: Exception) -> None:
        self.rest_errors += 1
        self.last_error = f"{what}: {exc!r}"
        if self.rest_errors == 1 or self.rest_errors % 50 == 0:
            logger.warning("Binance %s failed (%d REST errors so far): %r", what, self.rest_errors, exc)

    def status(self) -> dict[str, object]:
        mark = self.latest_mark
        return {
            "liquidations": self.liquidations,
            "last_liquidation_at": self.last_liquidation_at.isoformat() if self.last_liquidation_at else None,
            "marks": self.marks,
            "rejected": self.rejected,
            "mark_price": str(mark.mark_price) if mark else None,
            "funding_rate": str(mark.funding_rate) if mark else None,
            "open_interest": str(self.open_interest[1]) if self.open_interest else None,
            "open_interest_polls": self.open_interest_polls,
            "open_interest_imported": self.open_interest_imported,
            "funding_imported": self.funding_imported,
            "rest_errors": self.rest_errors,
            "last_error": self.last_error,
        }
