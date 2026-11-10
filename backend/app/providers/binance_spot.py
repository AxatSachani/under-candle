"""Binance spot aggregate trades of a perpetual's symbol, for spot vs perpetual CVD.

The same trade path as the perpetual feed (BinanceFeed): sequential aggregate IDs, exact gaps
re-fetched by ID from the spot REST endpoint, resume from the last stored trade. Differences:
- spot endpoints (stream and /api/v3/aggTrades), and no order book or derivatives data;
- trades are stored under exchange BINANCE_SPOT and never published live or passed to the trade
  listeners: they are a reference series, not a market anyone trades or sets alerts on here;
- a backfill is announced on the perpetual's channel, whose charts show the spot CVD.
"""

from __future__ import annotations

import asyncio
import logging
from decimal import Decimal

import aiohttp
import orjson

from ..config import settings
from ..markets import Market, spot_market_for
from ..storage import Storage
from .binance import REST_PAGE, BinanceFeed

logger = logging.getLogger("binance.spot")


class BinanceSpotTrades(BinanceFeed):
    def __init__(self, storage: Storage, perp: Market):
        super().__init__(storage, spot_market_for(perp))
        self.perp = perp
        self.publish_live = False
        self.wall_detector = None  # no order book here
        self.iceberg_detector = None

    @property
    def announce_as(self) -> tuple[str, str]:
        return self.perp.exchange, self.perp.symbol

    async def fetch_agg_trades(self, **parameters: object) -> list[dict]:
        """One page of spot /api/v3/aggTrades; waits and retries on rate limits."""
        assert self.http is not None
        query = {"symbol": self.market.symbol, "limit": REST_PAGE, **parameters}
        while True:
            async with self.http.get(f"{settings.binance_spot_rest_url}/api/v3/aggTrades", params=query) as response:
                if response.status in (418, 429):
                    wait = int(response.headers.get("Retry-After", "60"))
                    logger.warning("Binance spot REST rate limited (HTTP %d); waiting %ds", response.status, wait)
                    await asyncio.sleep(wait)
                    continue
                response.raise_for_status()
                return await response.json(loads=orjson.loads)

    async def verify_tick(self) -> None:
        """Spot's tick only tells how prices are quoted; recorded for the status page."""
        assert self.http is not None
        try:
            async with self.http.get(f"{settings.binance_spot_rest_url}/api/v3/exchangeInfo", params={"symbol": self.market.symbol}) as response:
                response.raise_for_status()
                info = await response.json(loads=orjson.loads)
            symbol = next(item for item in info["symbols"] if item["symbol"] == self.market.symbol)
            self.exchange_tick = str(Decimal(next(item["tickSize"] for item in symbol["filters"] if item["filterType"] == "PRICE_FILTER")).normalize())
            self.tick_verified = True
        except Exception as exc:
            self.last_error = f"spot exchangeInfo failed: {exc}"
            logger.warning("Could not read the Binance spot tick for %s: %r", self.market.symbol, exc)

    async def run(self) -> None:
        self.http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30))
        await self.verify_tick()
        try:
            await self.resume()
        except Exception as exc:
            self.last_error = f"resume failed: {exc}"
            logger.exception("Could not read the last stored Binance spot trade; starting without backfill")
        self.tasks = [
            asyncio.create_task(self._backfill_worker()),
            asyncio.create_task(self._stream(f"{settings.binance_spot_ws_url}?streams={self.market.symbol.lower()}@aggTrade", "trades")),
        ]
        try:
            await asyncio.gather(*self.tasks)
        finally:
            for task in self.tasks:
                task.cancel()
            await asyncio.gather(*self.tasks, return_exceptions=True)

    def status(self) -> dict[str, object]:
        """The trade part of the perpetual feed's status (a spot feed has no book or derivatives)."""
        status = {key: value for key, value in super().status().items() if key not in ("orderbook", "derivatives", "book_connected", "derivatives_connected")}
        return {**status, "connected": self.trades_connected, "reference_for": self.perp.id}
