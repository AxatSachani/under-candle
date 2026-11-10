"""Iceberg candidates: taker orders that filled more at a price than the order book showed there.

One aggregate trade is one taker order's fills at one price, all at the same instant. If it filled
more than the size the book showed at that price just before it, the difference came from
liquidity that was not displayed: an iceberg's hidden part, or orders posted in the instant
before. Repeated at one price, that is replenishment, the signature of an iceberg (or of someone
re-posting as they are filled). Each candidate carries its evidence, and thresholds are applied
when reading, so they can be calibrated on what was recorded without detecting again.

How "shown just before" is known: the recorder applies Binance's depth diffs (every 100 ms, with
the matching engine's transaction time T). It keeps every level's changes of the last
history_seconds with the size before and after; a trade at time t is compared with the size from the last change
before t, or, with none in the window, the size before the first change after t (unchanged
since). Trades are held until the book has been updated past their time, so a depth update
arriving late can never make a filled level look hidden. Fills taken from the same book state by
several trades are counted once. Trades from before the first diff it saw (after a start or a
resync) are dropped: a level's earlier changes are unknown.

Not replayable: the diffs are not stored (only 500 ms snapshots, too coarse to tell hidden size
from orders posted between them).

An episode per (book side, exact price) starts with the first trade there and ends after
quiet_seconds without one, when price trades through the level ("broken"), or after
max_episode_seconds. Episodes with at least min_hidden_usd of hidden fills are recorded. A book
resync, a trade-ID gap or a silent trade stream clears all state.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal

UNIT = 100_000_000  # prices and quantities in 1e-8 units, as the local order book keeps them


@dataclass(frozen=True)
class Rules:
    """Detection settings, named by `version` (stored with each candidate). These only decide what
    is recorded; what is shown as an iceberg is decided when reading."""

    version: str = "c1"
    history_seconds: float = 5.0  # changes kept per level (covers the trade hold-back)
    quiet_seconds: float = 5.0
    max_episode_seconds: float = 600.0
    min_hidden_usd: float = 25_000  # recording floor


RULES = Rules()


@dataclass
class IcebergCandidate:
    time_ms: int  # when the episode ended
    start_ms: int
    side: str  # "bid" or "ask": the book side that absorbed the trades
    price_units: int
    traded_units: int
    hidden_units: int  # filled beyond what was shown
    shown_max_units: int  # the most shown at the price just before any of its trades
    hidden_trades: int  # trades that filled more than was shown
    trades: int
    outcome: str  # "held" or "broken"
    rules_version: str = RULES.version

    def row(self, exchange: str, symbol: str) -> list[object]:
        """The iceberg_candidates row (sql/011), in its column order."""
        amount = lambda units: Decimal(units) / UNIT  # noqa: E731
        when = lambda ms: datetime.fromtimestamp(ms / 1000, timezone.utc)  # noqa: E731
        return [
            when(self.time_ms), when(self.start_ms), exchange, symbol, self.side, amount(self.price_units), amount(self.traded_units),
            amount(self.hidden_units), amount(self.shown_max_units), self.hidden_trades, self.trades, self.outcome, self.rules_version,
        ]


ICEBERG_COLUMNS = [
    "event_time", "start_time", "exchange", "symbol", "side", "price", "traded", "hidden", "shown_max", "hidden_trades", "trades", "outcome", "rules",
]


@dataclass
class _Episode:
    start_ms: int
    last_trade_ms: int
    traded_units: int = 0
    hidden_units: int = 0
    shown_max_units: int = 0
    hidden_trades: int = 0
    trades: int = 0
    # The book state the last trade was compared with, and how much of it trades already took.
    state_ms: int | None = None
    taken_from_state: int = 0


class IcebergDetector:
    def __init__(self, rules: Rules = RULES):
        self.rules = rules
        # (side, price) -> deque of (T ms, size before, size after) over history_seconds
        self.changes: dict[tuple[str, int], deque] = {}
        self.pending: deque[tuple[int, int, int, str]] = deque()  # trades waiting for the book to pass them
        self.episodes: dict[tuple[str, int], _Episode] = {}
        self.book_ms = 0
        # Time of the first diff seen since the start or the last reset (None: none yet).
        self.watch_from_ms: int | None = None
        self.detected = 0
        self.resets = 0

    def reset(self) -> None:
        """Forget everything: after a book resync, or when trades may have been missed."""
        self.resets += 1
        self.changes.clear()
        self.pending.clear()
        self.episodes.clear()
        self.watch_from_ms = None

    def on_depth(self, time_ms: int, changed: list[tuple[str, int, int, int]]) -> None:
        """One applied depth diff: (side, price, size before, size after) for each level it set."""
        if self.watch_from_ms is None:
            self.watch_from_ms = time_ms
        self.book_ms = max(self.book_ms, time_ms)
        for side, price, before, after in changed:
            self.changes.setdefault((side, price), deque()).append((time_ms, before, after))

    def on_trade(self, time_ms: int, price_units: int, quantity_units: int, aggressor: str) -> None:
        if self.watch_from_ms is not None and time_ms > self.watch_from_ms:
            self.pending.append((time_ms, price_units, quantity_units, aggressor))

    def _shown_before(self, key: tuple[str, int], time_ms: int, current: int) -> tuple[int, int | None]:
        """The size at the level just before `time_ms`, and the time of the change it came from
        (None: unchanged across the whole window)."""
        changes = self.changes.get(key)
        if not changes:
            return current, None
        before = None
        for change in changes:
            if change[0] >= time_ms:
                break
            before = change
        if before is not None:
            return before[2], before[0]
        return changes[0][1], None  # unchanged from before the first change in the window

    def on_book(self, bids: dict[int, int], asks: dict[int, int], best_bid: int, best_ask: int) -> list[IcebergCandidate]:
        """Called with the full local book at each emit. Compares the held trades the book has
        passed, then ends episodes. Returns the candidates to record."""
        rules = self.rules
        # A trade at the newest applied update's time could still have a change at that time to come.
        while self.pending and self.pending[0][0] < self.book_ms:
            trade_ms, price, quantity, aggressor = self.pending.popleft()
            side = "bid" if aggressor == "SELL" else "ask"
            key = (side, price)
            shown, state_ms = self._shown_before(key, trade_ms, (bids if side == "bid" else asks).get(price, 0))
            episode = self.episodes.get(key)
            if episode is None:
                episode = self.episodes[key] = _Episode(start_ms=trade_ms, last_trade_ms=trade_ms)
            if state_ms != episode.state_ms or episode.trades == 0:
                episode.state_ms, episode.taken_from_state = state_ms, 0
            from_shown = min(quantity, max(0, shown - episode.taken_from_state))
            episode.taken_from_state += from_shown
            hidden = quantity - from_shown
            episode.traded_units += quantity
            episode.hidden_units += hidden
            episode.hidden_trades += hidden > 0
            episode.trades += 1
            episode.shown_max_units = max(episode.shown_max_units, shown)
            episode.last_trade_ms = max(episode.last_trade_ms, trade_ms)
        horizon = self.book_ms - rules.history_seconds * 1000
        for key in list(self.changes):
            changes = self.changes[key]
            while changes and changes[0][0] < horizon:
                changes.popleft()
            if not changes:
                del self.changes[key]
        found: list[IcebergCandidate] = []
        for key in list(self.episodes):
            side, price = key
            episode = self.episodes[key]
            broken = best_bid < price if side == "bid" else best_ask > price
            quiet = self.book_ms - episode.last_trade_ms > rules.quiet_seconds * 1000
            if not (broken or quiet or self.book_ms - episode.start_ms > rules.max_episode_seconds * 1000):
                continue
            del self.episodes[key]
            if episode.hidden_units / UNIT * price / UNIT >= rules.min_hidden_usd:
                found.append(IcebergCandidate(
                    time_ms=self.book_ms, start_ms=episode.start_ms, side=side, price_units=price, traded_units=episode.traded_units,
                    hidden_units=episode.hidden_units, shown_max_units=episode.shown_max_units, hidden_trades=episode.hidden_trades,
                    trades=episode.trades, outcome="broken" if broken else "held", rules_version=rules.version,
                ))
                self.detected += 1
        return found
