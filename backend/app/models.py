from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Literal

@dataclass(frozen=True, slots=True)
class Trade:
    event_time: datetime
    received_at: datetime
    exchange: str
    symbol: str
    price: Decimal
    quantity: Decimal
    quote_quantity: Decimal
    aggressor_side: Literal["BUY", "SELL"]
    buyer_is_maker: bool
    raw_payload: str
    # The exchange's sequential trade ID (Binance aggregate trade ID), when it has one. Live
    # clients use it to add only trades newer than a stored snapshot, without double counting.
    trade_id: int | None = None

    def wire(self):
        return {
            "type": "trade",
            "id": self.trade_id,
            "event_time": self.event_time.isoformat(),
            "received_at": self.received_at.isoformat(),
            "exchange": self.exchange,
            "symbol": self.symbol,
            "price": str(self.price),
            "quantity": str(self.quantity),
            "quote_quantity": str(self.quote_quantity),
            "aggressor_side": self.aggressor_side,
            "buyer_is_maker": self.buyer_is_maker,
        }


@dataclass(frozen=True, slots=True)
class OrderBookSnapshot:
    """A full order book snapshot; each one replaces the previous (no incremental diffs)."""

    event_time: datetime
    received_at: datetime
    exchange: str
    symbol: str
    bids: tuple[tuple[Decimal, Decimal], ...]  # (price, quantity), best (highest) first
    asks: tuple[tuple[Decimal, Decimal], ...]  # (price, quantity), best (lowest) first
    raw_payload: str

    def wire(self):
        return {
            "type": "book",
            "event_time": self.event_time.isoformat(),
            "exchange": self.exchange,
            "symbol": self.symbol,
            "bids": [[str(price), str(quantity)] for price, quantity in self.bids],
            "asks": [[str(price), str(quantity)] for price, quantity in self.asks],
        }
