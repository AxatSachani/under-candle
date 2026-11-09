"""The markets this platform records, keyed by (exchange, symbol) as stored with each trade.

One exchange (Binance USD-M futures) can carry several symbols. Which ones are recorded is set
by BINANCE_SYMBOLS ("BTCUSDT:0.1,ETHUSDT:0.01": symbol and price tick); each tick is checked
against the exchange's instrument metadata when its feed starts.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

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

    @property
    def key(self) -> tuple[str, str]:
        return (self.exchange, self.symbol)

    @property
    def id(self) -> str:
        """"EXCHANGE:SYMBOL", the form clients and logs use."""
        return f"{self.exchange}:{self.symbol}"


def parse_symbols(text: str) -> list[tuple[str, Decimal]]:
    """"BTCUSDT:0.1,ETHUSDT:0.01" -> [("BTCUSDT", Decimal("0.1")), ...]; raises on bad input."""
    pairs: list[tuple[str, Decimal]] = []
    for item in (part.strip() for part in text.split(",")):
        if not item:
            continue
        symbol, _, tick = item.partition(":")
        symbol = symbol.strip().upper()
        try:
            price_tick = Decimal(tick.strip())
        except InvalidOperation as exc:
            raise ValueError(f"bad price tick in {item!r}; expected SYMBOL:TICK") from exc
        if not symbol.isalnum() or not price_tick.is_finite() or price_tick <= 0:
            raise ValueError(f"bad market {item!r}; expected SYMBOL:TICK such as BTCUSDT:0.1")
        if any(existing == symbol for existing, _ in pairs):
            raise ValueError(f"{symbol} is listed twice")
        pairs.append((symbol, price_tick))
    if not pairs:
        raise ValueError("no markets configured")
    return pairs


def _markets() -> dict[tuple[str, str], Market]:
    # BINANCE_SYMBOLS unset keeps the single-market settings (SYMBOL, BINANCE_PRICE_TICK).
    configured = settings.binance_symbols or f"{settings.symbol}:{settings.binance_price_tick}"
    markets = {}
    for symbol, tick in parse_symbols(configured):
        market = Market(
            exchange=settings.binance_exchange,
            provider="BINANCE",
            label="Binance USD-M Futures",
            symbol=symbol,
            price_tick=tick,
            tick_source="checked against /fapi/v1/exchangeInfo when the feed starts",
            depth_levels=settings.binance_book_levels,
            book_interval_ms=settings.binance_book_ms,
            trade_ids=True,
        )
        markets[market.key] = market
    return markets


MARKETS = _markets()
DEFAULT_MARKET = next(iter(MARKETS.values()))
DEFAULT_EXCHANGE = DEFAULT_MARKET.exchange
DEFAULT_SYMBOL = DEFAULT_MARKET.symbol


def market_for(exchange: str, symbol: str) -> Market | None:
    return MARKETS.get((exchange, symbol.upper()))


# Spot trades recorded beside each perpetual (providers/binance_spot.py) for spot vs perp CVD. A
# reference series only: not in MARKETS, so it is never a chart, an alert or a research market.
SPOT_EXCHANGE = "BINANCE_SPOT"


def spot_market_for(perp: Market) -> Market:
    """The Binance spot market of a perpetual's symbol (BTCUSDT perp -> BTCUSDT spot)."""
    return Market(
        exchange=SPOT_EXCHANGE, provider="BINANCE", label="Binance spot", symbol=perp.symbol,
        # Spot's own tick is read from its exchangeInfo; prices are stored as traded either way.
        price_tick=perp.price_tick, tick_source="Binance spot exchangeInfo", depth_levels=0, book_interval_ms=0, trade_ids=True,
    )
