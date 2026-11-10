"""A full-depth local order book kept in sync from a snapshot plus diff events.

Binance USD-M procedure (https://developers.binance.com/docs/derivatives/usds-margined-futures/
websocket-market-streams/How-to-manage-a-local-order-book-correctly):

1. Buffer diff events from the stream, then fetch a REST snapshot (lastUpdateId).
2. Drop events with final update ID u < lastUpdateId.
3. The first applied event must have U <= lastUpdateId <= u.
4. Every later event's pu (previous final update ID) must equal the last applied u;
   otherwise updates were missed and the book is rebuilt from a new snapshot.
5. Quantities are absolute; a quantity of 0 removes the level.
6. Only the top 1000 levels are maintained by the stream, so the book is trimmed to that.

Prices and quantities are kept as integers in 1e-8 units, so nothing is ever rounded.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal

UNIT = 100_000_000


def to_units(value: str | Decimal) -> int:
    units = Decimal(value) * UNIT
    if units != units.to_integral_value():
        raise ValueError(f"{value} has more than 8 decimal places")
    return int(units)


class BookGap(Exception):
    """Updates were missed: the book must be rebuilt from a new snapshot."""


@dataclass
class LocalOrderBook:
    bids: dict[int, int] = field(default_factory=dict)  # price units -> quantity units
    asks: dict[int, int] = field(default_factory=dict)
    last_update_id: int | None = None  # u of the last applied event (or the snapshot ID)
    synced: bool = False  # True once the first event after the snapshot was applied
    event_time_ms: int = 0
    # Levels per side the stream maintains; reads never look beyond them (see trim).
    max_levels: int = 1000

    def load_snapshot(self, last_update_id: int, bids: list, asks: list) -> None:
        self.bids = {to_units(price): to_units(quantity) for price, quantity in bids if to_units(quantity) > 0}
        self.asks = {to_units(price): to_units(quantity) for price, quantity in asks if to_units(quantity) > 0}
        self.last_update_id = last_update_id
        self.synced = False

    def apply(self, event: dict, changes: list[tuple[str, int, int, int]] | None = None) -> bool:
        """Apply one diff event. False if it predates the snapshot (dropped); raises BookGap
        if an update is missing. `changes`, when given, receives (side, price, size before, size
        after) for each level the event set ("bid"/"ask", 1e-8 units)."""
        if self.last_update_id is None:
            raise BookGap("no snapshot loaded")
        first, final, previous = int(event["U"]), int(event["u"]), int(event["pu"])
        if final < self.last_update_id:
            return False
        if not self.synced:
            if not first <= self.last_update_id <= final:
                raise BookGap(f"first event {first}..{final} does not cover snapshot {self.last_update_id}")
            self.synced = True
        elif previous != self.last_update_id:
            raise BookGap(f"event pu {previous} != last applied u {self.last_update_id}")
        for name, side, levels in (("bid", self.bids, event["b"]), ("ask", self.asks, event["a"])):
            for price, quantity in levels:
                price_units, quantity_units = to_units(price), to_units(quantity)
                if changes is not None:
                    changes.append((name, price_units, side.get(price_units, 0), quantity_units))
                if quantity_units == 0:
                    side.pop(price_units, None)
                else:
                    side[price_units] = quantity_units
        self.last_update_id = final
        self.event_time_ms = int(event.get("T", event.get("E", 0)))
        best_bid, best_ask = self.best()
        if best_bid is not None and best_ask is not None and best_bid >= best_ask:
            raise BookGap(f"crossed book: bid {best_bid} >= ask {best_ask}")
        return True

    def trim(self, levels: int) -> None:
        """Keep only the best `levels` per side. The diff stream maintains the top 1000
        levels only, so a level that drifts beyond them never gets its removal and would
        otherwise linger as stale liquidity."""
        for side, best_first in ((self.bids, True), (self.asks, False)):
            if len(side) > levels:
                for price in sorted(side, reverse=best_first)[levels:]:
                    del side[price]

    def best(self) -> tuple[int | None, int | None]:
        return (max(self.bids) if self.bids else None), (min(self.asks) if self.asks else None)

    def _best(self) -> tuple[list[tuple[int, int]], list[tuple[int, int]]]:
        """The maintained levels: bids highest first, asks lowest first."""
        return sorted(self.bids.items(), reverse=True)[:self.max_levels], sorted(self.asks.items())[:self.max_levels]

    def top(self, levels: int) -> tuple[list[tuple[int, int]], list[tuple[int, int]]]:
        """Best `levels` per side: bids highest first, asks lowest first."""
        bids, asks = self._best()
        return bids[:levels], asks[:levels]

    def grouped(self, row_units: int, rows: int) -> tuple[list[tuple[int, int]], list[tuple[int, int]]]:
        """Quantity per price row of `row_units` (row = floor(price / row) * row), the `rows`
        rows nearest the touch on each side; bids highest first, asks lowest first."""
        best_bids, best_asks = self._best()
        bid_rows: dict[int, int] = {}
        for price, quantity in best_bids:
            row = price // row_units * row_units
            bid_rows[row] = bid_rows.get(row, 0) + quantity
        ask_rows: dict[int, int] = {}
        for price, quantity in best_asks:
            row = price // row_units * row_units
            ask_rows[row] = ask_rows.get(row, 0) + quantity
        return sorted(bid_rows.items(), reverse=True)[:rows], sorted(ask_rows.items())[:rows]
