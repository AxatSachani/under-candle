"""The markets this platform records, keyed by the `exchange` value stored with each trade."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

from .config import settings


@dataclass(frozen=True)
class Market:
    exchange: str  # value of trades.exchange / orderbook_snapshots.exchange
    provider: str
    label: str
    symbol: str
    price_tick: Decimal
    # Whether the tick was confirmed against the exchange's own instrument metadata.
    tick_source: str
    depth_levels: int
    book_interval_ms: int
    # True when every trade carries a sequential ID: gaps are detectable exactly and
    # missed trades can be re-fetched. False means outages can only be inferred.
    trade_ids: bool


def _markets() -> dict[str, Market]:
    return {
        settings.binance_exchange: Market(
            exchange=settings.binance_exchange,
            provider="BINANCE",
            label="Binance USD-M Futures",
            symbol=settings.symbol,
            price_tick=Decimal(settings.binance_price_tick),
            tick_source="checked against /fapi/v1/exchangeInfo when the feed starts",
            depth_levels=settings.binance_book_levels,
            book_interval_ms=settings.binance_book_ms,
            trade_ids=True,
        )
    }


MARKETS = _markets()
DEFAULT_EXCHANGE = settings.binance_exchange
