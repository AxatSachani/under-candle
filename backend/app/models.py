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

    def wire(self):
        return {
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
