"""Pulled walls: large resting orders near price that disappear as price approaches, without
being traded. Detected live in the recorder from the full local order book and the trades.

This is evidence, not a verdict: an order pulled as price nears it is what spoofing looks like,
but so is a large trader changing their mind. Each event therefore carries what was observed
(size before and after, how long it rested, how close price was when it appeared and when it
went, and how much traded at that price meanwhile), and the terminal calls it a pulled wall.

Rules (class Rules; all on one row size per market, detection_ticks ticks, within track_bps of the mid):
- only rows the local book fully covers are watched: it keeps the best 1000 levels per side,
  which on BTCUSDT reach only ~20 bps from the mid, and a level beyond them is not "gone" but
  unknown. A wall that leaves the covered depth stops being watched, with no event;
- a **wall** is a row with at least wall_multiple x the median resting size of that side's rows
  in the band, and at least min_wall_usd in value;
- it is **pulled** when, after resting at least min_rest_seconds, its size falls by at least
  pull_fraction from its peak within the last pull_window_seconds, that peak was still a wall
  (a wall that shrank away gradually and then lost its remnant is not one pull), while price is within
  near_bps of it and at least as close as when the wall appeared (pulled as price came, not as
  price left);
- the drop is confirmed settle_seconds later (book time): trades and depth arrive on separate
  streams, so a fill can show in the book before its trades do. It counts only if trades at
  that row since the window began are still under traded_share_max of what disappeared (it was
  not filled) and the row has not refilled. A row reports at most once per cooldown_seconds.

A book resync (a fresh snapshot) clears all state, so rebuilding the book is never a "pull".
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from statistics import median

@dataclass(frozen=True)
class Rules:
    """The thresholds, named by `version` (stored with each event). Change a value only together
    with a new version, so events found under different rules are never mixed up."""

    version: str = "2"
    detection_ticks: int = 10
    track_bps: float = 50
    # Calibrated on 6 h of recorded BTCUSDT (scripts/pulled_walls_replay.py, 2026-11-09): within
    # 15 bps the median $1 row held 2.9 BTC and the 99.9th percentile 40. Version 1 (5x, $100k)
    # fired ~1000 times an hour, mostly market makers re-quoting ladders as price ticked; 15x and
    # $1M fire ~9 an hour, walls of ~35 BTC median, none pulled together with another.
    wall_multiple: float = 15.0
    min_wall_usd: float = 1_000_000
    min_rest_seconds: float = 10.0
    pull_fraction: float = 0.7
    pull_window_seconds: float = 3.0
    traded_share_max: float = 0.25
    near_bps: float = 20.0
    cooldown_seconds: float = 30.0
    settle_seconds: float = 2.0


RULES = Rules()
UNIT = 100_000_000  # prices and quantities in 1e-8 units, as the local order book keeps them


@dataclass
class PulledWall:
    time_ms: int
    side: str  # "bid" or "ask": which side of the book the wall rested on
    row_units: int  # the row's lower price
    row_size_units: int
    size_before_units: int
    size_after_units: int
    rested_ms: int
    distance_bps: float  # mid to the row's middle when pulled
    formed_distance_bps: float  # ... when the wall appeared
    traded_units: int  # traded at that row from the window's start to confirmation
    mid_units: int
    rules_version: str = RULES.version

    def row(self, exchange: str, symbol: str) -> list[object]:
        """The pulled_walls row (sql/010), in its column order."""
        amount = lambda units: Decimal(units) / UNIT  # noqa: E731
        return [
            datetime.fromtimestamp(self.time_ms / 1000, timezone.utc), exchange, symbol, self.side, amount(self.row_units), amount(self.row_size_units),
            amount(self.size_before_units), amount(self.size_after_units), self.rested_ms, self.distance_bps, self.formed_distance_bps,
            amount(self.traded_units), amount(self.mid_units), self.rules_version,
        ]

    def wire(self, exchange: str, symbol: str) -> dict[str, object]:
        """What pull:<exchange>:<symbol> carries (the same fields /api/v1/pulled-walls returns)."""
        row = self.row(exchange, symbol)
        return {"type": "pulled_wall", **{column: (value.isoformat() if isinstance(value, datetime) else str(value) if isinstance(value, Decimal) else value) for column, value in zip(PULLED_WALL_COLUMNS, row)}}


PULLED_WALL_COLUMNS = [
    "event_time", "exchange", "symbol", "side", "row_price", "row_size", "size_before", "size_after", "rested_ms",
    "distance_bps", "formed_distance_bps", "traded", "mid_price", "rules",
]


@dataclass
class _Wall:
    since_ms: int
    formed_distance_bps: float
    peak_units: int
    # (time ms, size units, traded units so far) over the pull window
    history: deque = field(default_factory=deque)
    # A drop waiting for confirmation, and the trade counter where its window began.
    pending: PulledWall | None = None
    traded_base: int = 0


class PulledWallDetector:
    def __init__(self, price_tick_units: int, rules: Rules = RULES):
        self.rules = rules
        self.tick_units = price_tick_units
        self.row_units = price_tick_units * rules.detection_ticks
        self.walls: dict[tuple[str, int], _Wall] = {}
        # Traded quantity per (side consumed, row) since the detector started (monotonic counters).
        self.traded: dict[tuple[str, int], int] = {}
        self.cooldown: dict[tuple[str, int], int] = {}
        self.detected = 0
        self.resets = 0

    def reset(self) -> None:
        """Forget everything: after a book resync, or when trades may have been missed (fills
        would then look like pulls)."""
        self.resets += 1
        self.walls.clear()
        self.traded.clear()
        self.cooldown.clear()

    def on_trade(self, price_units: int, quantity_units: int, aggressor: str) -> None:
        """A sell aggressor trades against resting bids, a buy against resting asks."""
        side = "bid" if aggressor == "SELL" else "ask"
        key = (side, price_units // self.row_units * self.row_units)
        self.traded[key] = self.traded.get(key, 0) + quantity_units

    def _distance_bps(self, row: int, mid: int) -> float:
        return abs(row + self.row_units / 2 - mid) / mid * 10_000

    def _covered(self, side: str, row: int, bid_floor: int, ask_ceiling: int) -> bool:
        """Whether every price in the row lies within the book's maintained depth."""
        return row >= bid_floor if side == "bid" else row + self.row_units - self.tick_units <= ask_ceiling

    def on_book(self, time_ms: int, bids: dict[int, int], asks: dict[int, int], bid_floor: int, ask_ceiling: int) -> list[PulledWall]:
        """The book grouped at the detection row size (row -> quantity, 1e-8 units) and its
        deepest maintained bid and ask prices. Returns the pulls confirmed by this call."""
        if not bids or not asks:
            return []
        rules = self.rules
        mid = (max(bids) + min(asks) + self.row_units) // 2
        # Trade counters and cooldowns only matter near price: forget the rest.
        self.traded = {key: value for key, value in self.traded.items() if self._distance_bps(key[1], mid) <= 2 * rules.track_bps}
        self.cooldown = {key: until for key, until in self.cooldown.items() if until > time_ms}
        events: list[PulledWall] = []
        for side, rows in (("bid", bids), ("ask", asks)):
            band = {
                row: quantity for row, quantity in rows.items()
                if self._distance_bps(row, mid) <= rules.track_bps and self._covered(side, row, bid_floor, ask_ceiling)
            }
            sizes = [quantity for quantity in band.values() if quantity > 0]
            typical = median(sizes) if sizes else 0
            threshold = max(typical * rules.wall_multiple, rules.min_wall_usd * UNIT * UNIT / max(mid, 1))
            # Walls already followed: update, and check whether they were pulled.
            for key in [key for key in self.walls if key[0] == side]:
                row = key[1]
                wall = self.walls[key]
                if not self._covered(side, row, bid_floor, ask_ceiling):
                    del self.walls[key]  # beyond the known depth: its size is unknown now
                    continue
                size = band.get(row, 0)
                traded = self.traded.get(key, 0)
                if wall.pending is not None:
                    event = wall.pending
                    if time_ms < event.time_ms + rules.settle_seconds * 1000:
                        continue
                    traded_total = traded - wall.traded_base
                    removed = event.size_before_units - event.size_after_units
                    if traded_total < rules.traded_share_max * removed and size <= (1 - rules.pull_fraction) * event.size_before_units:
                        event.traded_units = traded_total
                        events.append(event)
                        self.cooldown[key] = event.time_ms + int(rules.cooldown_seconds * 1000)
                        self.detected += 1
                    del self.walls[key]  # confirmed, filled or refilled: either way this episode is over
                    continue
                distance = self._distance_bps(row, mid)
                if distance > rules.track_bps:
                    del self.walls[key]  # price moved away from it: no longer watched
                    continue
                wall.history.append((time_ms, size, traded))
                while wall.history and wall.history[0][0] < time_ms - rules.pull_window_seconds * 1000:
                    wall.history.popleft()
                wall.peak_units = max(wall.peak_units, size)
                window_peak = max(entry[1] for entry in wall.history)
                removed = window_peak - size
                if window_peak <= 0 or removed < rules.pull_fraction * window_peak:
                    continue
                if window_peak < threshold:
                    del self.walls[key]  # it had already shrunk below a wall: a remnant went, not a wall
                    continue
                base = wall.history[0][2]
                rested = time_ms - wall.since_ms
                if (
                    traded - base < rules.traded_share_max * removed
                    and rested >= rules.min_rest_seconds * 1000
                    and distance <= rules.near_bps
                    and distance <= wall.formed_distance_bps
                    and self.cooldown.get(key, 0) <= time_ms
                ):
                    wall.pending = PulledWall(
                        rules_version=rules.version, time_ms=time_ms, side=side, row_units=row, row_size_units=self.row_units, size_before_units=window_peak,
                        size_after_units=size, rested_ms=rested, distance_bps=round(distance, 2), formed_distance_bps=round(wall.formed_distance_bps, 2),
                        traded_units=traded - base, mid_units=mid,
                    )
                    wall.traded_base = base
                else:
                    del self.walls[key]  # gone, but filled, too young, too far or cooling down
            # New walls.
            for row, quantity in band.items():
                key = (side, row)
                if key in self.walls or quantity < threshold or self.cooldown.get(key, 0) > time_ms:
                    continue
                self.walls[key] = _Wall(since_ms=time_ms, formed_distance_bps=self._distance_bps(row, mid), peak_units=quantity,
                                        history=deque([(time_ms, quantity, self.traded.get(key, 0))]))
        return events
