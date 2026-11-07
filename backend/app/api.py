from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import clickhouse_connect
from clickhouse_connect.driver.binding import DT64Param
from fastapi import APIRouter, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from redis.asyncio import Redis

from .config import settings
from . import bar_cache
from .markets import DEFAULT_EXCHANGE, MARKETS, Market
from .signals import HIGHER_TIMEFRAME, Signal, SignalBar, SignalParameters, detect_signals
from .footprint import (
    DEFAULT_DISPLAY_AGGREGATION,
    DEFAULT_IMBALANCE_RATIO,
    DEFAULT_STACKED_MINIMUM,
    DEFAULT_VALUE_AREA_PERCENT,
    FootprintBar,
    PriceLevel,
    aggregation_to_units,
    build_bar,
    build_profile,
    price_to_units,
    session_start_for,
    supported_aggregations,
    units_to_price,
)

logger = logging.getLogger("orderflow.api")

router = APIRouter()
# The live WebSocket authenticates itself (see market_socket); HTTP routes use require_user.
ws_router = APIRouter()
# Fails at import (i.e. at startup) if a tick is invalid or the default row size is not a tick multiple.
MARKET_AGGREGATIONS = {exchange: supported_aggregations(market.price_tick) for exchange, market in MARKETS.items()}
DISPLAY_AGGREGATIONS = MARKET_AGGREGATIONS[DEFAULT_EXCHANGE]
INTERVALS = {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600}


def price_bucket_sql(expression: str) -> str:
    """SQL for the display row of a Decimal price: floor division on exact 1e-8 units.

    intDiv truncates toward zero, so negative remainders are corrected to match
    footprint.bucket_price_units. Uses the `step_units` query parameter.
    """
    units = f"toInt64({expression} * 100000000)"
    return f"(intDiv({units}, {{step_units:Int64}}) - if(modulo({units}, {{step_units:Int64}}) < 0, 1, 0)) * {{step_units:Int64}}"


PRICE_UNITS_SQL = price_bucket_sql("price")


# -- per-minute trade rollups (sql/007) -----------------------------------------------------
TRADE_ROLLUP = "trades_1m"
_ROLLUP_RECHECK_SECONDS = 30
_rollup_state = {"ready": False, "checked": 0.0}


def trade_rollups_ready() -> bool:
    """Whether footprint_1m / bars_1m were backfilled and verified (cached briefly)."""
    now = time.monotonic()
    if _rollup_state["ready"] or now - _rollup_state["checked"] < _ROLLUP_RECHECK_SECONDS:
        return bool(_rollup_state["ready"])
    _rollup_state["checked"] = now
    ch = client()
    try:
        _rollup_state["ready"] = bool(ch.query(
            "SELECT count() FROM rollup_state FINAL WHERE name = {name:String}", parameters={"name": TRADE_ROLLUP},
        ).result_rows[0][0])
    except Exception:
        logger.exception("Could not read rollup state; using raw trades")
        _rollup_state["ready"] = False
    finally:
        ch.close()
    return bool(_rollup_state["ready"])


def rollup_split(start: datetime, end: datetime, *, ready: bool | None = None) -> tuple[datetime, datetime]:
    """(m0, m1): the whole minutes [m0, m1) inside [start, end) that come from the rollups.
    Raw trades cover [start, m0) and [m1, end). Without verified rollups m0 = m1 = end, so
    everything is read from raw trades."""
    if not (trade_rollups_ready() if ready is None else ready):
        return end, end
    first = datetime.fromtimestamp(-(-int(start.timestamp() * 1000) // 60_000) * 60, timezone.utc)
    last = datetime.fromtimestamp(int(end.timestamp() * 1000) // 60_000 * 60, timezone.utc)
    return (first, last) if first < last else (end, end)


# Raw trades outside the rollup minutes; uses the start/end/m0/m1 parameters.
RAW_EDGES = """((event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {m0:DateTime64(3, 'UTC')})
       OR (event_time >= {m1:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}))"""
ROLLUP_MINUTES = "minute >= {m0:DateTime64(3, 'UTC')} AND minute < {m1:DateTime64(3, 'UTC')}"


class PreciseClient:
    """A ClickHouse client that binds datetime parameters with their full precision.

    clickhouse-connect formats a datetime parameter as whole seconds, silently dropping the
    milliseconds that DateTime64(3) comparisons need (an exact-millisecond lookup would
    match nothing). Every datetime is therefore sent wrapped as a DT64Param.
    """

    def __init__(self, inner: Any):
        self.inner = inner

    def query(self, sql: str, parameters: dict | None = None, **kwargs: Any) -> Any:
        if parameters:
            parameters = {key: DT64Param(value) if isinstance(value, datetime) else value for key, value in parameters.items()}
        return self.inner.query(sql, parameters=parameters, **kwargs)

    def raw_query(self, sql: str, parameters: dict | None = None, **kwargs: Any) -> bytes:
        if parameters:
            parameters = {key: DT64Param(value) if isinstance(value, datetime) else value for key, value in parameters.items()}
        return self.inner.raw_query(sql, parameters=parameters, **kwargs)


    def insert(self, *args: Any, **kwargs: Any) -> Any:
        return self.inner.insert(*args, **kwargs)

    def close(self) -> None:
        self.inner.close()


def client() -> PreciseClient:
    return PreciseClient(
        clickhouse_connect.get_client(
            host=settings.clickhouse_host,
            port=settings.clickhouse_port,
            username=settings.clickhouse_user,
            password=settings.clickhouse_password,
            database=settings.clickhouse_database,
        )
    )


def decimal_string(value: Decimal | None) -> str | None:
    if value is None:
        return None
    return format(value.normalize(), "f")


def units_string(value: int | None) -> str | None:
    return decimal_string(units_to_price(value)) if value is not None else None


def resolve_market(exchange: str) -> Market:
    market = MARKETS.get(exchange)
    if market is None:
        raise HTTPException(status_code=422, detail={"message": f"Unknown exchange {exchange!r}", "allowed": list(MARKETS)})
    return market


def parse_aggregation(value: str, exchange: str = DEFAULT_EXCHANGE) -> Decimal:
    try:
        aggregation = Decimal(value)
    except (InvalidOperation, ValueError) as exc:
        raise HTTPException(status_code=422, detail="aggregation must be a decimal") from exc
    allowed = MARKET_AGGREGATIONS[resolve_market(exchange).exchange]
    if aggregation not in allowed:
        raise HTTPException(
            status_code=422,
            detail={
                "message": f"Unsupported aggregation; row sizes must be whole multiples of the price tick {decimal_string(MARKETS[exchange].price_tick)}",
                "allowed": [decimal_string(item) for item in allowed],
            },
        )
    return aggregation


def as_utc(value: datetime, field: str) -> datetime:
    if value.tzinfo is None:
        raise HTTPException(status_code=422, detail=f"{field} must include a timezone")
    return value.astimezone(timezone.utc)


def resolve_range(
    *,
    interval_seconds: int,
    candles: int,
    start: datetime | None,
    end: datetime | None,
) -> tuple[int, int]:
    if (start is None) != (end is None):
        raise HTTPException(status_code=422, detail="start and end must be provided together")
    if start is None:
        end_epoch = int(datetime.now(timezone.utc).timestamp())
        last_epoch = end_epoch // interval_seconds * interval_seconds
        return last_epoch - (candles - 1) * interval_seconds, last_epoch + interval_seconds

    start_epoch = int(as_utc(start, "start").timestamp())
    end_epoch = int(as_utc(end, "end").timestamp())
    first_epoch = start_epoch // interval_seconds * interval_seconds
    if end_epoch <= first_epoch:
        raise HTTPException(status_code=422, detail="end must be after start")
    bar_count = (end_epoch - 1 - first_epoch) // interval_seconds + 1
    if bar_count > 2_000:
        raise HTTPException(status_code=422, detail="requested range exceeds 2000 candles")
    return first_epoch, end_epoch


def query_aggregated_rows(
    *,
    exchange: str,
    symbol: str,
    seconds: int,
    start: datetime,
    end: datetime,
    aggregation_units: int,
) -> list[tuple[datetime, int, Decimal, Decimal]]:
    """Bid/ask volume per (bar, display price row) over [start, end).

    Whole minutes come from footprint_1m, edge minutes from raw trades; both are summed
    exactly. Price rows use floor division on exact 1e-8 units (intDiv truncates toward
    zero, so negative remainders are corrected), matching footprint.bucket_price_units.
    """
    m0, m1 = rollup_split(start, end)
    ch = client()
    sql = f"""
    SELECT bucket, price_units, sum(bid_qty), sum(ask_qty) FROM (
      SELECT toDateTime(toStartOfInterval(minute, INTERVAL {seconds} SECOND), 'UTC') AS bucket, {PRICE_UNITS_SQL} AS price_units,
             sum(bid_qty) AS bid_qty, sum(ask_qty) AS ask_qty
      FROM footprint_1m
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {ROLLUP_MINUTES}
      GROUP BY bucket, price_units
      UNION ALL
      SELECT toDateTime(toStartOfInterval(event_time, INTERVAL {seconds} SECOND), 'UTC') AS bucket, {PRICE_UNITS_SQL} AS price_units,
             toDecimal128(sumIf(quantity, aggressor_side='SELL'), 8) AS bid_qty, toDecimal128(sumIf(quantity, aggressor_side='BUY'), 8) AS ask_qty
      FROM trades
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {RAW_EDGES}
      GROUP BY bucket, price_units
    )
    GROUP BY bucket, price_units
    ORDER BY bucket, price_units
    """
    try:
        result = ch.query(
            sql,
            parameters={"step_units": aggregation_units, "symbol": symbol, "exchange": exchange, "start": start, "end": end, "m0": m0, "m1": m1},
        )
        # clickhouse-connect already returns Decimal for Decimal columns; avoid re-parsing.
        buckets: dict[datetime, datetime] = {}
        rows = []
        for bucket, price_units, bid, ask in result.result_rows:
            normalized = buckets.get(bucket)
            if normalized is None:
                normalized = buckets[bucket] = (
                    bucket.astimezone(timezone.utc) if bucket.tzinfo is not None else bucket.replace(tzinfo=timezone.utc)
                )
            rows.append((
                normalized,
                int(price_units),
                bid if isinstance(bid, Decimal) else Decimal(str(bid)),
                ask if isinstance(ask, Decimal) else Decimal(str(ask)),
            ))
        return rows
    finally:
        ch.close()


def query_price_profile(
    *,
    exchange: str,
    symbol: str,
    start: datetime,
    end: datetime,
    aggregation_units: int,
) -> list[PriceLevel]:
    """Bid/ask volume per display price row over [start, end) (rollup minutes + raw edges)."""
    m0, m1 = rollup_split(start, end)
    ch = client()
    sql = f"""
    SELECT price_units, sum(bid_qty), sum(ask_qty) FROM (
      SELECT {PRICE_UNITS_SQL} AS price_units, sum(bid_qty) AS bid_qty, sum(ask_qty) AS ask_qty
      FROM footprint_1m
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {ROLLUP_MINUTES}
      GROUP BY price_units
      UNION ALL
      SELECT {PRICE_UNITS_SQL} AS price_units,
             toDecimal128(sumIf(quantity, aggressor_side='SELL'), 8) AS bid_qty, toDecimal128(sumIf(quantity, aggressor_side='BUY'), 8) AS ask_qty
      FROM trades
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {RAW_EDGES}
      GROUP BY price_units
    )
    GROUP BY price_units
    ORDER BY price_units
    """
    try:
        result = ch.query(
            sql,
            parameters={"step_units": aggregation_units, "symbol": symbol, "exchange": exchange, "start": start, "end": end, "m0": m0, "m1": m1},
        )
        return [
            PriceLevel(int(price_units), Decimal(str(bid)), Decimal(str(ask)))
            for price_units, bid, ask in result.result_rows
        ]
    finally:
        ch.close()


def query_bar_stats(
    *,
    exchange: str,
    symbol: str,
    seconds: int,
    start: datetime,
    end: datetime,
) -> dict[datetime, tuple[Decimal, Decimal, Decimal, Decimal, int]]:
    """Per-candle OHLC and trade count (bars_1m minutes + raw edges).

    Open and close follow trade order: event time, then aggregate trade ID for trades
    sharing a millisecond. Buckets shorter than a minute (or not whole minutes) cannot be
    built from per-minute rollups, so they are read from raw trades only.
    """
    m0, m1 = rollup_split(start, end, ready=None if seconds % 60 == 0 else False)
    ch = client()
    sql = f"""
    SELECT bucket, argMinMerge(open), max(high), min(low), argMaxMerge(close), sum(trades) FROM (
      SELECT toDateTime(toStartOfInterval(minute, INTERVAL {seconds} SECOND), 'UTC') AS bucket,
             open, CAST(high AS Decimal(20, 8)) AS high, CAST(low AS Decimal(20, 8)) AS low, close, toUInt64(trades) AS trades
      FROM bars_1m
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {ROLLUP_MINUTES}
      UNION ALL
      SELECT toDateTime(toStartOfInterval(event_time, INTERVAL {seconds} SECOND), 'UTC') AS bucket,
             argMinState(price, (event_time, agg_trade_id)) AS open, max(price) AS high, min(price) AS low,
             argMaxState(price, (event_time, agg_trade_id)) AS close, count() AS trades
      FROM trades
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {RAW_EDGES}
      GROUP BY bucket
    )
    GROUP BY bucket
    ORDER BY bucket
    """
    try:
        result = ch.query(
            sql,
            parameters={"symbol": symbol, "exchange": exchange, "start": start, "end": end, "m0": m0, "m1": m1},
        )
        return {
            (
                bucket.astimezone(timezone.utc)
                if bucket.tzinfo is not None
                else bucket.replace(tzinfo=timezone.utc)
            ): (Decimal(str(open_)), Decimal(str(high)), Decimal(str(low)), Decimal(str(close)), int(trades))
            for bucket, open_, high, low, close, trades in result.result_rows
        }
    finally:
        ch.close()


def query_delta(*, exchange: str, symbol: str, start: datetime, end: datetime) -> Decimal:
    """Aggressive buy minus aggressive sell quantity over [start, end)."""
    if end <= start:
        return Decimal("0")
    m0, m1 = rollup_split(start, end)
    ch = client()
    try:
        result = ch.query(
            f"""
            SELECT sum(delta) FROM (
              SELECT sum(ask_qty) - sum(bid_qty) AS delta FROM footprint_1m
              WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {ROLLUP_MINUTES}
              UNION ALL
              SELECT toDecimal128(sumIf(quantity, aggressor_side='BUY') - sumIf(quantity, aggressor_side='SELL'), 8) AS delta FROM trades
              WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {RAW_EDGES}
            )
            """,
            parameters={"symbol": symbol, "exchange": exchange, "start": start, "end": end, "m0": m0, "m1": m1},
        )
        return Decimal(str(result.result_rows[0][0]))
    finally:
        ch.close()


Moments = tuple[float, float, float]  # volume, sum(price * qty), sum(price^2 * qty)


def _moments_sql(group: str) -> str:
    return f"""
    SELECT {"bucket," if group else ""} sum(v), sum(pv), sum(p2v) FROM (
      SELECT {group.replace("BUCKET", "minute")} sum(toFloat64(bid_qty + ask_qty)) AS v,
             sum(toFloat64(price) * toFloat64(bid_qty + ask_qty)) AS pv,
             sum(pow(toFloat64(price), 2) * toFloat64(bid_qty + ask_qty)) AS p2v
      FROM footprint_1m
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {ROLLUP_MINUTES}
      {"GROUP BY bucket" if group else ""}
      UNION ALL
      SELECT {group.replace("BUCKET", "event_time")} sum(toFloat64(quantity)) AS v,
             sum(toFloat64(price) * toFloat64(quantity)) AS pv,
             sum(pow(toFloat64(price), 2) * toFloat64(quantity)) AS p2v
      FROM trades
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}} AND {RAW_EDGES}
      {"GROUP BY bucket" if group else ""}
    )
    {"GROUP BY bucket ORDER BY bucket" if group else ""}
    """


def query_bar_moments(*, exchange: str, symbol: str, seconds: int, start: datetime, end: datetime) -> dict[datetime, Moments]:
    """Volume-weighted price moments per bar (exact tick prices; floats for display maths)."""
    m0, m1 = rollup_split(start, end)
    group = f"toDateTime(toStartOfInterval(BUCKET, INTERVAL {seconds} SECOND), 'UTC') AS bucket,"
    ch = client()
    try:
        rows = ch.query(_moments_sql(group), parameters={"symbol": symbol, "exchange": exchange, "start": start, "end": end, "m0": m0, "m1": m1}).result_rows
        return {_utc(bucket): (float(v), float(pv), float(p2v)) for bucket, v, pv, p2v in rows}
    finally:
        ch.close()


def query_moments(*, exchange: str, symbol: str, start: datetime, end: datetime) -> Moments:
    if end <= start:
        return (0.0, 0.0, 0.0)
    m0, m1 = rollup_split(start, end)
    ch = client()
    try:
        v, pv, p2v = ch.query(_moments_sql(""), parameters={"symbol": symbol, "exchange": exchange, "start": start, "end": end, "m0": m0, "m1": m1}).result_rows[0]
        return (float(v or 0), float(pv or 0), float(p2v or 0))
    finally:
        ch.close()


def session_vwaps(bars: list, bar_sessions: list[datetime], moments: dict[datetime, Moments], openings: dict[datetime, Moments]) -> list[tuple[str | None, str | None]]:
    """(VWAP, standard deviation) at each bar's close, anchored at its session start."""
    running: dict[datetime, list[float]] = {}
    result: list[tuple[str | None, str | None]] = []
    for bar, session in zip(bars, bar_sessions):
        totals = running.setdefault(session, list(openings.get(session, (0.0, 0.0, 0.0))))
        for index, value in enumerate(moments.get(bar.start, (0.0, 0.0, 0.0))):
            totals[index] += value
        volume, weighted, squared = totals
        if volume <= 0:
            result.append((None, None))
            continue
        vwap = weighted / volume
        result.append((f"{vwap:.2f}", f"{max(0.0, squared / volume - vwap * vwap) ** 0.5:.2f}"))
    return result


def query_recent_trades(*, exchange: str, symbol: str, limit: int, end: datetime | None = None) -> list[dict[str, object]]:
    """Newest trades first; with `end`, only trades before it (a replay's tape)."""
    ch = client()
    try:
        result = ch.query(
            f"""
            SELECT event_time, price, quantity, aggressor_side
            FROM trades
            WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
              {"AND event_time < {end:DateTime64(3, 'UTC')} AND event_time >= {end:DateTime64(3, 'UTC')} - INTERVAL 1 DAY" if end else ""}
            ORDER BY event_time DESC
            LIMIT {{limit:UInt32}}
            """,
            parameters={"symbol": symbol, "exchange": exchange, "limit": limit, "end": end},
        )
        return [
            {
                "type": "trade",
                "event_time": (event_time if event_time.tzinfo else event_time.replace(tzinfo=timezone.utc)).isoformat(),
                "price": decimal_string(Decimal(str(price))),
                "quantity": decimal_string(Decimal(str(quantity))),
                "aggressor_side": side,
            }
            for event_time, price, quantity, side in result.result_rows
        ]
    finally:
        ch.close()


def query_latest_book(*, exchange: str, symbol: str, at: datetime | None = None) -> dict[str, object] | None:
    """The newest stored snapshot, or with `at` the one in force at that time (within 1 minute)."""
    ch = client()
    try:
        result = ch.query(
            f"""
            SELECT event_time, bid_prices, bid_quantities, ask_prices, ask_quantities
            FROM orderbook_snapshots
            WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
              {"AND event_time <= {at:DateTime64(3, 'UTC')} AND event_time > {at:DateTime64(3, 'UTC')} - INTERVAL 1 MINUTE" if at else ""}
            ORDER BY event_time DESC
            LIMIT 1
            """,
            parameters={"symbol": symbol, "exchange": exchange, "at": at},
        )
        if not result.result_rows:
            return None
        event_time, bid_prices, bid_quantities, ask_prices, ask_quantities = result.result_rows[0]
        event_time = event_time if event_time.tzinfo else event_time.replace(tzinfo=timezone.utc)
        return {
            "type": "book",
            "event_time": event_time.isoformat(),
            "exchange": exchange,
            "symbol": symbol,
            "bids": [[decimal_string(Decimal(str(p))), decimal_string(Decimal(str(q)))] for p, q in zip(bid_prices, bid_quantities)],
            "asks": [[decimal_string(Decimal(str(p))), decimal_string(Decimal(str(q)))] for p, q in zip(ask_prices, ask_quantities)],
        }
    finally:
        ch.close()


def group_rows(levels: list[tuple[Decimal, Decimal]], row: Decimal, rows: int, *, descending: bool) -> list[list[str]]:
    """Quantity per price row (row = floor(price / row) * row), the `rows` nearest the touch."""
    grouped: dict[Decimal, Decimal] = {}
    for price, quantity in levels:
        key = (price / row).to_integral_value(rounding="ROUND_FLOOR") * row
        grouped[key] = grouped.get(key, Decimal(0)) + quantity
    ordered = sorted(grouped.items(), reverse=descending)[:rows]
    return [[decimal_string(price), decimal_string(quantity)] for price, quantity in ordered]


def query_depth_levels(*, exchange: str, symbol: str, at: datetime | None) -> tuple[datetime, list, list] | None:
    """The stored full-depth book ($1 rows) newest, or in force at `at` (within 1 minute)."""
    ch = client()
    try:
        result = ch.query(
            f"""
            SELECT event_time, bid_prices, bid_quantities, ask_prices, ask_quantities FROM orderbook_depth
            WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
              {"AND event_time <= {at:DateTime64(3, 'UTC')} AND event_time > {at:DateTime64(3, 'UTC')} - INTERVAL 1 MINUTE" if at else ""}
            ORDER BY event_time DESC LIMIT 1
            """,
            parameters={"symbol": symbol, "exchange": exchange, "at": at},
        )
        if not result.result_rows:
            return None
        event_time, bid_prices, bid_quantities, ask_prices, ask_quantities = result.result_rows[0]
        return _utc(event_time), list(zip(bid_prices, bid_quantities)), list(zip(ask_prices, ask_quantities))
    finally:
        ch.close()


ROLLUP_SECONDS = 10

HeatmapCells = list[tuple[datetime, int, str, str]]


def _utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _aligned(value: datetime) -> bool:
    return value.microsecond == 0 and int(value.timestamp()) % ROLLUP_SECONDS == 0


# Heatmap sources: the exact top levels every 500 ms, or the full-depth book in $1 rows.
TOP_LEVELS = ("orderbook_snapshots", "orderbook_snapshots_10s", "orderbook_levels_10s")
FULL_DEPTH = ("orderbook_depth", "orderbook_depth_snapshots_10s", "orderbook_depth_levels_10s")
DEPTH_ROW_UNITS = 100_000_000  # full-depth rows are $1


def query_heatmap(
    *, exchange: str, symbol: str, slice_seconds: int, start: datetime, end: datetime, aggregation_units: int,
    tables: tuple[str, str, str] = TOP_LEVELS,
) -> tuple[dict[datetime, int], HeatmapCells]:
    """Snapshot counts per time slice, and mean resting bid/ask per (slice, price row).

    The mean (summed quantity / snapshots in the slice, a missing level counting as zero) is
    computed in ClickHouse with banker's rounding to 8 dp. Whole 10 s buckets are read from
    the rollup tables; when the range ends mid-bucket (a replay clock), the remainder is read
    from raw snapshots and added to the same sums and counts. A start or slice that is not
    10 s aligned falls back to raw snapshots throughout. All paths give identical values.
    """
    kwargs = {"exchange": exchange, "symbol": symbol, "slice_seconds": slice_seconds, "aggregation_units": aggregation_units, "tables": tables}
    if slice_seconds % ROLLUP_SECONDS or not _aligned(start):
        return query_heatmap_raw(start=start, end=end, **kwargs)
    if _aligned(end):
        return query_heatmap_rollup(start=start, end=end, **kwargs)
    split = datetime.fromtimestamp(int(end.timestamp()) // ROLLUP_SECONDS * ROLLUP_SECONDS, timezone.utc)
    if split <= start:
        return query_heatmap_raw(start=start, end=end, **kwargs)
    rollup_counts, rollup_levels = _rollup_sql(slice_seconds, "start", "split", tables)
    raw_counts, raw_levels = _raw_sql(slice_seconds, "split", "end", tables)
    parameters = {"step_units": aggregation_units, "symbol": symbol, "exchange": exchange, "start": start, "split": split, "end": end}
    counts_sql = f"SELECT slice, sum(n) AS n FROM ({rollup_counts} UNION ALL {raw_counts}) GROUP BY slice"
    return _run_heatmap(counts_sql, f"{rollup_levels} UNION ALL {raw_levels}", slice_seconds, parameters)


def query_heatmap_best(**kwargs: Any) -> tuple[dict[datetime, int], HeatmapCells, dict[str, int], set[datetime]]:
    """The heatmap from the best source per slice: rows of $1 or more use the full-depth
    book wherever it was recorded and the top levels elsewhere (e.g. before full-depth
    recording began); finer rows always use the exact top levels. Also returns the source
    counts and the set of slices that come from the full-depth book."""
    top_counts, top_cells = query_heatmap(**kwargs, tables=TOP_LEVELS)
    if kwargs["aggregation_units"] < DEPTH_ROW_UNITS or kwargs["aggregation_units"] % DEPTH_ROW_UNITS:
        return top_counts, top_cells, {"top_levels": len(top_counts), "full_depth": 0}, set()
    depth_counts, depth_cells = query_heatmap(**kwargs, tables=FULL_DEPTH)
    full = {slice_start for slice_start, n in depth_counts.items() if n}
    counts = {**{key: value for key, value in top_counts.items() if key not in full}, **{key: depth_counts[key] for key in full}}
    cells = sorted([cell for cell in top_cells if cell[0] not in full] + [cell for cell in depth_cells if cell[0] in full], key=lambda cell: (cell[0], cell[1]))
    return counts, cells, {"top_levels": len(counts) - len(full), "full_depth": len(full)}, full


def _run_heatmap(counts_sql: str, levels_sql: str, slice_seconds: int, parameters: dict) -> tuple[dict[datetime, int], HeatmapCells]:
    """`levels_sql` yields (slice, side, price, quantity) rows; `counts_sql` yields (slice, n)."""
    sql = f"""
    SELECT l.slice, l.price_units,
           toString(roundBankers(toDecimal256(l.bid, 20) / c.n, 8)),
           toString(roundBankers(toDecimal256(l.ask, 20) / c.n, 8))
    FROM (
      SELECT slice, {PRICE_UNITS_SQL} AS price_units, sumIf(quantity, side = 'bid') AS bid, sumIf(quantity, side = 'ask') AS ask
      FROM ({levels_sql})
      GROUP BY slice, price_units
    ) AS l
    INNER JOIN ({counts_sql}) AS c ON l.slice = c.slice
    ORDER BY l.slice, l.price_units
    """
    ch = client()
    try:
        counts = {_utc(slice_start): int(n) for slice_start, n in ch.query(counts_sql, parameters=parameters).result_rows}
        cells = [
            (_utc(slice_start), int(price_units), bid, ask)
            for slice_start, price_units, bid, ask in ch.query(sql, parameters=parameters).result_rows
        ]
        return counts, cells
    finally:
        ch.close()


def _rollup_sql(slice_seconds: int, start_name: str, end_name: str, tables: tuple[str, str, str] = TOP_LEVELS) -> tuple[str, str]:
    """(counts, levels) SQL over the 10 s rollups for [start_name, end_name) parameters."""
    window = f"""
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
        AND bucket >= toDateTime({{{start_name}:DateTime64(3, 'UTC')}}, 'UTC') AND bucket < toDateTime({{{end_name}:DateTime64(3, 'UTC')}}, 'UTC')
    """
    counts_sql = f"""
      SELECT toStartOfInterval(bucket, INTERVAL {slice_seconds} SECOND) AS slice, sum(snapshots) AS n
      FROM {tables[1]} {window}
      GROUP BY slice
    """
    levels_sql = f"""
      SELECT toStartOfInterval(bucket, INTERVAL {slice_seconds} SECOND) AS slice, toString(side) AS side, price, quantity_sum AS quantity
      FROM {tables[2]} {window}
    """
    return counts_sql, levels_sql


def _raw_sql(slice_seconds: int, start_name: str, end_name: str, tables: tuple[str, str, str] = TOP_LEVELS) -> tuple[str, str]:
    """(counts, levels) SQL over raw snapshots for [start_name, end_name) parameters."""
    window = f"""
      WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
        AND event_time >= {{{start_name}:DateTime64(3, 'UTC')}} AND event_time < {{{end_name}:DateTime64(3, 'UTC')}}
    """
    counts_sql = f"""
      SELECT toStartOfInterval(event_time, INTERVAL {slice_seconds} SECOND) AS slice, count() AS n
      FROM {tables[0]} {window}
      GROUP BY slice
    """
    side_sql = """
      SELECT toStartOfInterval(event_time, INTERVAL {slice_seconds} SECOND) AS slice, '{side}' AS side,
             level.1 AS price, toDecimal128(level.2, 8) AS quantity
      FROM """ + tables[0] + """
      ARRAY JOIN arrayZip({prices}, {quantities}) AS level
      {window}
    """
    levels_sql = (
        side_sql.format(slice_seconds=slice_seconds, side="bid", prices="bid_prices", quantities="bid_quantities", window=window)
        + " UNION ALL "
        + side_sql.format(slice_seconds=slice_seconds, side="ask", prices="ask_prices", quantities="ask_quantities", window=window)
    )
    return counts_sql, levels_sql


def query_heatmap_rollup(
    *, exchange: str, symbol: str, slice_seconds: int, start: datetime, end: datetime, aggregation_units: int,
    tables: tuple[str, str, str] = TOP_LEVELS,
) -> tuple[dict[datetime, int], HeatmapCells]:
    counts_sql, levels_sql = _rollup_sql(slice_seconds, "start", "end", tables)
    parameters = {"step_units": aggregation_units, "symbol": symbol, "exchange": exchange, "start": start, "end": end}
    return _run_heatmap(counts_sql, levels_sql, slice_seconds, parameters)


def query_heatmap_raw(
    *, exchange: str, symbol: str, slice_seconds: int, start: datetime, end: datetime, aggregation_units: int,
    tables: tuple[str, str, str] = TOP_LEVELS,
) -> tuple[dict[datetime, int], HeatmapCells]:
    counts_sql, levels_sql = _raw_sql(slice_seconds, "start", "end", tables)
    parameters = {"step_units": aggregation_units, "symbol": symbol, "exchange": exchange, "start": start, "end": end}
    return _run_heatmap(counts_sql, levels_sql, slice_seconds, parameters)


def query_large_orders(
    *, exchange: str, symbol: str, start: datetime, end: datetime, min_quantity: Decimal, limit: int
) -> list[dict[str, object]]:
    """Aggressive orders over [start, end): fills sharing a timestamp and side are summed.

    One market order that sweeps several price levels arrives as several fills with the
    same event time and aggressor side. The feed has no order IDs, so this grouping is an
    approximation: two separate orders in the same millisecond and side would be merged.
    """
    ch = client()
    try:
        result = ch.query(
            """
            SELECT event_time, aggressor_side, sum(quantity) AS total_quantity,
                   sum(price * quantity) / sum(quantity) AS vwap, min(price) AS low, max(price) AS high, count() AS fills
            FROM trades
            WHERE symbol={symbol:String} AND exchange={exchange:String}
              AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
            GROUP BY event_time, aggressor_side
            HAVING total_quantity >= {min_quantity:Decimal(20, 8)}
            ORDER BY event_time DESC
            LIMIT {limit:UInt32}
            """,
            parameters={
                "symbol": symbol, "exchange": exchange, "start": start, "end": end,
                "min_quantity": min_quantity, "limit": limit,
            },
        )
        return [
            {
                "event_time": _utc(t).isoformat(),
                "aggressor_side": side,
                "quantity": decimal_string(Decimal(str(quantity))),
                "vwap": decimal_string(Decimal(str(vwap)).quantize(Decimal("0.01"))),
                "low": decimal_string(Decimal(str(low))),
                "high": decimal_string(Decimal(str(high))),
                "fills": int(fills),
            }
            for t, side, quantity, vwap, low, high, fills in result.result_rows
        ]
    finally:
        ch.close()


def query_feed_gaps(
    *, exchange: str, symbol: str, start: datetime, end: datetime, min_gap_seconds: int
) -> tuple[datetime | None, list[tuple[datetime, datetime]]]:
    """Periods inside [start, end) with no order book snapshot for at least min_gap_seconds.

    Snapshots normally arrive every ~200 ms, so a long silence means the feed (or this
    machine) was offline, not that the market was quiet. Also returns when book recording
    began: gaps before that cannot be detected this way.
    """
    ch = client()
    parameters = {"symbol": symbol, "exchange": exchange, "start": start, "end": end, "gap_ms": min_gap_seconds * 1000}
    try:
        first = ch.query(
            "SELECT min(event_time), count() FROM orderbook_snapshots WHERE symbol={symbol:String} AND exchange={exchange:String}",
            parameters=parameters,
        ).result_rows[0]
        coverage_start = _utc(first[0]) if first[1] else None
        rows = ch.query(
            """
            SELECT previous, event_time FROM (
              SELECT event_time, lagInFrame(event_time) OVER (ORDER BY event_time) AS previous
              FROM (
                SELECT DISTINCT event_time FROM orderbook_snapshots
                WHERE symbol={symbol:String} AND exchange={exchange:String}
                  AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
              )
            )
            WHERE previous > toDateTime64('1971-01-01', 3, 'UTC')
              AND dateDiff('millisecond', previous, event_time) >= {gap_ms:UInt32}
            ORDER BY previous
            """,
            parameters=parameters,
        ).result_rows
        return coverage_start, [(_utc(previous), _utc(following)) for previous, following in rows]
    finally:
        ch.close()


# Trade IDs are checked in blocks of this many: a block whose distinct count (groupBitmap:
# exact, and far cheaper than uniqExact) equals its ID span is complete, so only blocks with
# holes are read row by row. A block's first/last trade time is its min/max event time:
# Binance aggregate trade times never decrease as IDs increase.
ID_BLOCK = 100_000

IdBlock = tuple[int, int, int, int, datetime, datetime]  # first id, last id, rows, distinct ids, first time, last time


def stitch_id_blocks(blocks: list[IdBlock]) -> tuple[list[tuple[datetime, datetime, int]], list[tuple[int, int]], int]:
    """From per-block ID summaries (in ID order): the gaps between blocks, the ID ranges of
    blocks that have holes inside them, and the number of duplicate rows."""
    between = [
        (previous[5], following[4], following[0] - previous[1] - 1)
        for previous, following in zip(blocks, blocks[1:])
        if following[0] > previous[1] + 1
    ]
    holed = [(first, last) for first, last, _, distinct, _, _ in blocks if last - first + 1 > distinct]
    duplicates = sum(rows - distinct for _, _, rows, distinct, _, _ in blocks)
    return between, holed, duplicates


def query_trade_id_gaps(*, exchange: str, symbol: str, start: datetime, end: datetime) -> tuple[list[tuple[datetime, datetime, int]], int]:
    """Exact trade gaps for feeds with sequential aggregate trade IDs (Binance): each jump in
    stored IDs inside [start, end) as (last trade before, first trade after, IDs missing),
    plus the number of duplicate IDs stored in the range."""
    ch = client()
    parameters = {"symbol": symbol, "exchange": exchange, "start": start, "end": end, "block": ID_BLOCK}
    window = """
      FROM trades
      WHERE symbol={symbol:String} AND exchange={exchange:String}
        AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
    """
    try:
        blocks = [
            (int(first), int(last), int(rows), int(distinct), _utc(first_time), _utc(last_time))
            for _, first, last, rows, distinct, first_time, last_time in ch.query(
                f"""
                SELECT intDiv(agg_trade_id, {{block:UInt64}}) AS block, min(agg_trade_id), max(agg_trade_id), count(),
                       groupBitmap(agg_trade_id), min(event_time), max(event_time)
                {window}
                GROUP BY block ORDER BY block
                """,
                parameters=parameters,
            ).result_rows
        ]
        gaps, holed, duplicates = stitch_id_blocks(blocks)
        for first, last in holed:
            rows = ch.query(
                f"""
                SELECT previous_time, event_time, id - previous_id - 1 FROM (
                  SELECT id, event_time,
                         lagInFrame(id) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous_id,
                         lagInFrame(event_time) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous_time
                  FROM (SELECT DISTINCT agg_trade_id AS id, event_time {window} AND agg_trade_id BETWEEN {{first:UInt64}} AND {{last:UInt64}})
                )
                WHERE previous_id > 0 AND id > previous_id + 1
                """,
                parameters={**parameters, "first": first, "last": last},
            ).result_rows
            gaps.extend((_utc(before), _utc(after), int(missing)) for before, after, missing in rows)
        return sorted(gaps), duplicates
    finally:
        ch.close()


def query_data_gaps(*, market: Market, start: datetime, end: datetime) -> list[tuple[datetime, datetime]]:
    """Periods where stored trades may be incomplete: exact ID gaps when the feed has trade
    IDs, otherwise order book silences of >= 10 s (the trade feed shares that connection)."""
    if market.trade_ids:
        gaps, _ = query_trade_id_gaps(exchange=market.exchange, symbol=market.symbol, start=start, end=end)
        return [(before, after) for before, after, _ in gaps]
    _, gaps = query_feed_gaps(exchange=market.exchange, symbol=market.symbol, start=start, end=end, min_gap_seconds=10)
    return gaps


def serialize_level(level: PriceLevel) -> dict[str, object]:
    return {
        "price": units_string(level.price_units),
        "bid": decimal_string(level.bid),
        "ask": decimal_string(level.ask),
        "delta": decimal_string(level.delta),
        "volume": decimal_string(level.volume),
        "buy_imbalance": level.buy_imbalance,
        "sell_imbalance": level.sell_imbalance,
        "buy_stacked": level.buy_stacked,
        "sell_stacked": level.sell_stacked,
        "is_poc": level.is_poc,
    }


def serialize_bar(
    bar: FootprintBar,
    stats: tuple[Decimal, Decimal, Decimal, Decimal, int] | None = None,
    session_cvd: Decimal | None = None,
) -> dict[str, object]:
    open_, high, low, close, trades = stats if stats else (None, None, None, None, 0)
    return {
        "time": bar.start.isoformat(),
        "session_cvd": decimal_string(session_cvd),
        "open": decimal_string(open_),
        "high": decimal_string(high),
        "low": decimal_string(low),
        "close": decimal_string(close),
        "trades": trades,
        "rows": [serialize_level(level) for level in bar.levels],
        "volume": decimal_string(bar.volume),
        "delta": decimal_string(bar.delta),
        "poc": units_string(bar.poc_units),
        "vah": units_string(bar.vah_units),
        "val": units_string(bar.val_units),
    }


@router.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


def _feed(request: Request, exchange: str) -> object | None:
    return (getattr(request.app.state, "feeds", None) or {}).get(exchange)


def market_description(market: Market, feed: object | None) -> dict[str, object]:
    verified = getattr(feed, "tick_verified", None) if feed is not None else None
    return {
        "provider": market.provider,
        "label": market.label,
        "exchange": market.exchange,
        "symbol": market.symbol,
        "price_tick": decimal_string(market.price_tick),
        "price_tick_verified": bool(verified),
        "price_tick_source": market.tick_source,
        "trade_side_source": "buyer_is_maker",
        "trade_ids": market.trade_ids,
        "depth_levels": market.depth_levels,
        "book_interval_ms": market.book_interval_ms,
        "display_aggregation_default": decimal_string(DEFAULT_DISPLAY_AGGREGATION),
        "display_aggregations": [decimal_string(item) for item in MARKET_AGGREGATIONS[market.exchange]],
        "display_aggregation_rule": "whole multiples of price_tick",
    }


@router.get("/api/v1/markets")
async def markets(request: Request) -> dict[str, object]:
    """Every recorded market; `exchange` selects one in the other endpoints."""
    return {
        "default": DEFAULT_EXCHANGE,
        "markets": [market_description(market, _feed(request, market.exchange)) for market in MARKETS.values()],
    }


@router.get("/api/v1/market/status")
async def market_status(request: Request, exchange: str = Query(default=DEFAULT_EXCHANGE)) -> dict[str, object]:
    market = resolve_market(exchange)
    return market_description(market, _feed(request, market.exchange))


@router.get("/api/v1/feed/status")
async def feed_status(request: Request, exchange: str = Query(default=DEFAULT_EXCHANGE)) -> dict[str, object]:
    """Ingestion health: feed connection and counters, plus storage queue and insert state."""
    market = resolve_market(exchange)
    feed = _feed(request, market.exchange)
    storage = getattr(request.app.state, "storage", None)
    return {
        "exchange": market.exchange,
        "ingest_enabled": settings.ingest_enabled,
        "exactly_once": False,
        # Binance trade IDs make gaps exact and recoverable (within the backfill horizon).
        "gap_recovery": market.trade_ids,
        "feed": feed.status() if feed else None,
        "storage": storage.status() if storage else None,
    }


def compute_footprint_bars(
    *,
    exchange: str,
    symbol: str,
    seconds: int,
    first_epoch: int,
    end_epoch: int,
    aggregation_units: int,
    imbalance_ratio: Decimal,
    stacked_minimum: int,
    value_area_percent: Decimal,
) -> tuple[list[FootprintBar], dict[datetime, tuple[Decimal, Decimal, Decimal, Decimal, int]]]:
    """Footprint bars (one per interval, empty ones included) and OHLC stats over
    [first_epoch, end_epoch). Blocking: call it from a worker thread."""
    query_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    query_end = datetime.fromtimestamp(end_epoch, timezone.utc)
    rows = query_aggregated_rows(
        exchange=exchange, symbol=symbol, seconds=seconds, start=query_start, end=query_end, aggregation_units=aggregation_units,
    )
    bar_stats = query_bar_stats(exchange=exchange, symbol=symbol, seconds=seconds, start=query_start, end=query_end)
    grouped: dict[datetime, list[PriceLevel]] = {}
    for bucket, price_units, bid, ask in rows:
        grouped.setdefault(bucket, []).append(PriceLevel(price_units, bid, ask))
    bars = [
        build_bar(
            bucket,
            grouped.get(bucket, ()),
            price_step_units=aggregation_units,
            imbalance_ratio=imbalance_ratio,
            stacked_minimum=stacked_minimum,
            value_area_percent=value_area_percent,
        )
        for bucket in (datetime.fromtimestamp(epoch, timezone.utc) for epoch in range(first_epoch, end_epoch, seconds))
    ]
    return bars, bar_stats


def _day_tokens(**kwargs: Any) -> dict:
    ch = client()
    try:
        return bar_cache.day_tokens(ch, **kwargs)
    finally:
        ch.close()


async def build_footprint_bars(
    *,
    exchange: str,
    symbol: str,
    seconds: int,
    first_epoch: int,
    end_epoch: int,
    aggregation_units: int,
    imbalance_ratio: Decimal,
    stacked_minimum: int,
    value_area_percent: Decimal,
    session_timezone: str,
    session_start_hour: int,
) -> tuple[
    list[FootprintBar],
    dict[datetime, tuple[Decimal, Decimal, Decimal, Decimal, int]],
    list[Decimal],
    list[datetime],
]:
    """Bars for [first_epoch, end_epoch) with OHLC stats and session-anchored CVD per bar.

    Whole UTC days that are over come from the bar cache (validated against that day's
    trades) or are built once and cached; the rest is built on request. Building runs in
    worker threads so the event loop keeps serving other requests.
    """
    common = dict(
        exchange=exchange, symbol=symbol, seconds=seconds, aggregation_units=aggregation_units,
        imbalance_ratio=imbalance_ratio, stacked_minimum=stacked_minimum, value_area_percent=value_area_percent,
    )
    pieces: list[tuple[list[FootprintBar], dict]] = []
    days = bar_cache.closed_days(first_epoch, end_epoch) if 86_400 % seconds == 0 and trade_rollups_ready() else []
    covered_until = first_epoch
    if days:
        tokens = await asyncio.to_thread(_day_tokens, exchange=exchange, symbol=symbol, days=days)
        parameters = (str(imbalance_ratio), stacked_minimum, str(value_area_percent))
        keys = [bar_cache.cache_key(exchange=exchange, symbol=symbol, seconds=seconds, units=aggregation_units, parameters=parameters, day=day) for day in days]
        cached = await bar_cache.get_many(keys, [tokens[day] for day in days])
        for day, key, encoded in zip(days, keys, cached):
            if encoded is None:
                day_start = int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp())
                value = await asyncio.to_thread(compute_footprint_bars, **common, first_epoch=day_start, end_epoch=day_start + 86_400)
                await bar_cache.put(key, tokens[day], bar_cache.encode_day(*value))
            else:
                value = await asyncio.to_thread(bar_cache.decode_day, encoded)
            pieces.append(value)
        last = days[-1]
        covered_until = int(datetime(last.year, last.month, last.day, tzinfo=timezone.utc).timestamp()) + 86_400
    if covered_until < end_epoch:
        pieces.append(await asyncio.to_thread(compute_footprint_bars, **common, first_epoch=max(first_epoch, covered_until), end_epoch=end_epoch))

    range_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    range_end = datetime.fromtimestamp(end_epoch, timezone.utc)
    bars = [bar for piece_bars, _ in pieces for bar in piece_bars if range_start <= bar.start < range_end]
    bar_stats = {start: value for _, piece_stats in pieces for start, value in piece_stats.items() if range_start <= start < range_end}

    # Cumulative volume delta anchored at each session start: the delta traded between the
    # session start and the first loaded bar of that session, plus each bar's delta.
    bar_sessions = [session_start_for(bar.start, session_timezone, session_start_hour) for bar in bars]
    first_bar_of_session: dict[datetime, datetime] = {}
    for bar, session_start in zip(bars, bar_sessions):
        first_bar_of_session.setdefault(session_start, bar.start)
    opening_deltas = await asyncio.gather(
        *(
            asyncio.to_thread(query_delta, exchange=exchange, symbol=symbol, start=session_start, end=first_start)
            for session_start, first_start in first_bar_of_session.items()
        )
    )
    running = dict(zip(first_bar_of_session, opening_deltas))
    session_cvds: list[Decimal] = []
    for bar, session_start in zip(bars, bar_sessions):
        running[session_start] += bar.delta
        session_cvds.append(running[session_start])
    return bars, bar_stats, session_cvds, bar_sessions


@router.get("/api/v1/footprint")
async def footprint(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    aggregation: str = Query(default=str(DEFAULT_DISPLAY_AGGREGATION)),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    imbalance_ratio: str = Query(default=str(DEFAULT_IMBALANCE_RATIO)),
    stacked_minimum: int = Query(default=DEFAULT_STACKED_MINIMUM, ge=2, le=20),
    value_area_percent: str = Query(default=str(DEFAULT_VALUE_AREA_PERCENT)),
    session_timezone: str = Query(default="UTC"),
    session_start_hour: int = Query(default=0, ge=0, le=23),
    include_sessions: bool = Query(default=True, alias="sessions"),
) -> dict[str, object]:
    if interval not in INTERVALS:
        raise HTTPException(status_code=422, detail=f"Unsupported interval: {interval}")
    selected_aggregation = parse_aggregation(aggregation, exchange)
    try:
        selected_ratio = Decimal(imbalance_ratio)
        selected_value_area = Decimal(value_area_percent)
    except (InvalidOperation, ValueError) as exc:
        raise HTTPException(status_code=422, detail="ratio and value-area parameters must be decimals") from exc
    if selected_ratio <= 0 or not Decimal("0") < selected_value_area <= Decimal("1"):
        raise HTTPException(status_code=422, detail="ratio must be positive and value_area_percent must be in (0, 1]")
    try:
        ZoneInfo(session_timezone)
    except ZoneInfoNotFoundError as exc:
        raise HTTPException(status_code=422, detail="unknown session_timezone") from exc

    seconds = INTERVALS[interval]
    first_epoch, end_epoch = resolve_range(
        interval_seconds=seconds, candles=candles, start=start, end=end
    )
    query_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    query_end = datetime.fromtimestamp(end_epoch, timezone.utc)
    aggregation_units = aggregation_to_units(selected_aggregation)
    bars, bar_stats, session_cvds, bar_sessions = await build_footprint_bars(
        exchange=exchange, symbol=symbol,
        seconds=seconds,
        first_epoch=first_epoch,
        end_epoch=end_epoch,
        aggregation_units=aggregation_units,
        imbalance_ratio=selected_ratio,
        stacked_minimum=stacked_minimum,
        value_area_percent=selected_value_area,
        session_timezone=session_timezone,
        session_start_hour=session_start_hour,
    )
    # Session VWAP and its standard deviation, from exact tick prices.
    first_bar_of_session: dict[datetime, datetime] = {}
    for bar, session_start in zip(bars, bar_sessions):
        first_bar_of_session.setdefault(session_start, bar.start)
    moments, *opening_moments = await asyncio.gather(
        asyncio.to_thread(query_bar_moments, exchange=exchange, symbol=symbol, seconds=seconds, start=query_start, end=query_end),
        *(asyncio.to_thread(query_moments, exchange=exchange, symbol=symbol, start=session, end=first) for session, first in first_bar_of_session.items()),
    )
    vwaps = session_vwaps(bars, bar_sessions, moments, dict(zip(first_bar_of_session, opening_moments)))
    # Session profiles cover each whole session touched by the bars (from session start,
    # even if earlier than the first loaded bar), up to the requested range end.
    session_ranges: list[tuple[datetime, datetime, datetime]] = []
    if include_sessions:
        for session_start in sorted(
            {session_start_for(bar.start, session_timezone, session_start_hour) for bar in bars}
        ):
            session_end = session_start + timedelta(days=1)
            session_ranges.append((session_start, session_end, min(session_end, query_end)))
    profile_rows = await asyncio.gather(
        *(
            asyncio.to_thread(
                query_price_profile,
                exchange=exchange, symbol=symbol,
                start=session_start,
                end=covered_end,
                aggregation_units=aggregation_units,
            )
            for session_start, _, covered_end in session_ranges
        )
    )
    sessions = [
        (
            build_profile(
                session_start,
                session_end,
                levels,
                price_step_units=aggregation_units,
                imbalance_ratio=selected_ratio,
                stacked_minimum=stacked_minimum,
                value_area_percent=selected_value_area,
            ),
            covered_end,
        )
        for (session_start, session_end, covered_end), levels in zip(session_ranges, profile_rows)
    ]
    return {
        "exchange": exchange,
        "symbol": symbol,
        "interval": interval,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "price_tick": decimal_string(MARKETS[exchange].price_tick),
        "display_aggregation": decimal_string(selected_aggregation),
        "raw_prices_preserved": True,
        "calculation": {
            "imbalance_ratio": decimal_string(selected_ratio),
            "stacked_minimum": stacked_minimum,
            "value_area_percent": decimal_string(selected_value_area),
            "poc_tie_rule": "lowest_price",
            "value_area_tie_rule": "lower_price",
            "session_timezone": session_timezone,
            "session_start_hour": session_start_hour,
            "session_cvd": "cumulative ask-bid delta from session start through bar end",
            "vwap": "session VWAP and volume-weighted standard deviation of exact trade prices, at bar close",
        },
        "bars": [
            {**serialize_bar(bar, bar_stats.get(bar.start), cvd), "session_start": session_start.isoformat(), "vwap": vwap, "vwap_sd": sd}
            for bar, cvd, session_start, (vwap, sd) in zip(bars, session_cvds, bar_sessions, vwaps)
        ],
        "session_profiles": [
            {
                "start": profile.start.isoformat(),
                "end": profile.end.isoformat(),
                "covered_end": covered_end.isoformat(),
                "complete": covered_end >= profile.end,
                "rows": [serialize_level(level) for level in profile.levels],
                "volume": decimal_string(profile.volume),
                "poc": units_string(profile.poc_units),
                "vah": units_string(profile.vah_units),
                "val": units_string(profile.val_units),
            }
            for profile, covered_end in sessions
        ],
    }


def _jsonable(value: object) -> object:
    if isinstance(value, Decimal):
        return decimal_string(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, dict):
        return {key: _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    return value


def _book_evidence(
    signal: Signal,
    resting: dict[tuple[datetime, int], tuple[Decimal, Decimal]],
    snapshots: dict[datetime, int],
    aggregation_units: int,
    seconds: int,
) -> dict[str, object] | None:
    """Resting liquidity behind absorption and sweep signals, when the order book was recorded.

    Absorption: mean resting quantity on the absorbing side at the signal row during the bar.
    Sweep: mean resting quantity at the swept level during the bar before the sweep (the
    liquidity that was sitting there). `wall` uses the UI's rule: >= 3x the mean resting row.
    """
    if signal.kind == "absorption":
        when, side = signal.time, ("bid" if signal.direction == "bullish" else "ask")
    elif signal.kind == "liquidity_sweep":
        when, side = signal.time - timedelta(seconds=seconds), ("ask" if signal.direction == "bearish" else "bid")
    else:
        return None
    if not snapshots.get(when):
        return {"available": False}
    row = signal.price_units // aggregation_units * aggregation_units
    values = [
        quantities[0 if side == "bid" else 1]
        for (slice_start, _), quantities in resting.items()
        if slice_start == when and quantities[0 if side == "bid" else 1] > 0
    ]
    at_level = resting.get((when, row), (Decimal(0), Decimal(0)))[0 if side == "bid" else 1]
    mean_row = sum(values, Decimal(0)) / len(values) if values else Decimal(0)
    return {
        "available": True,
        "side": side,
        "resting_at_level": at_level,
        "mean_resting_row": mean_row.quantize(Decimal("0.00000001")),
        "wall": bool(values) and at_level >= mean_row * 3,
    }


async def load_signal_bars(
    *,
    exchange: str,
    symbol: str,
    seconds: int,
    first_epoch: int,
    end_epoch: int,
    aggregation_units: int,
    parameters: SignalParameters,
    session_timezone: str = "UTC",
    session_start_hour: int = 0,
) -> list[SignalBar]:
    """Bars for signal detection over [first_epoch, end_epoch) plus warmup bars before it, so
    the first bars in range have full lookback. Uses the default footprint calculation."""
    warmup = (parameters.lookback_bars + parameters.trapped_confirm_bars) * seconds
    bars, bar_stats, session_cvds, bar_sessions = await build_footprint_bars(
        exchange=exchange, symbol=symbol,
        seconds=seconds,
        first_epoch=first_epoch - warmup,
        end_epoch=end_epoch,
        aggregation_units=aggregation_units,
        imbalance_ratio=DEFAULT_IMBALANCE_RATIO,
        stacked_minimum=DEFAULT_STACKED_MINIMUM,
        value_area_percent=DEFAULT_VALUE_AREA_PERCENT,
        session_timezone=session_timezone,
        session_start_hour=session_start_hour,
    )
    # A bar is closed once its end has passed, in real time and within the requested range
    # (a replay ending mid-bar sees that bar as still forming).
    now = min(datetime.now(timezone.utc), datetime.fromtimestamp(end_epoch, timezone.utc))
    signal_bars: list[SignalBar] = []
    for bar, cvd, session_start in zip(bars, session_cvds, bar_sessions):
        stats = bar_stats.get(bar.start)
        open_, high, low, close = (price_to_units(value) for value in stats[:4]) if stats else (None, None, None, None)
        signal_bars.append(
            SignalBar(
                start=bar.start, seconds=seconds, levels=bar.levels,
                open_units=open_, high_units=high, low_units=low, close_units=close,
                volume=bar.volume, delta=bar.delta, session_cvd=cvd, session_start=session_start,
                closed=bar.start + timedelta(seconds=seconds) <= now,
            )
        )
    return signal_bars


@router.get("/api/v1/signals")
async def signals(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    aggregation: str = Query(default=str(DEFAULT_DISPLAY_AGGREGATION)),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    session_timezone: str = Query(default="UTC"),
    session_start_hour: int = Query(default=0, ge=0, le=23),
) -> dict[str, object]:
    """Phase 4 order-flow signals for the footprint window (see app/signals.py for the rules).

    Extra bars before the window are loaded so the first visible bars have full lookback.
    Signals on the bar that is still forming are flagged provisional.
    """
    if interval not in INTERVALS:
        raise HTTPException(status_code=422, detail=f"Unsupported interval: {interval}")
    try:
        ZoneInfo(session_timezone)
    except ZoneInfoNotFoundError as exc:
        raise HTTPException(status_code=422, detail="unknown session_timezone") from exc
    selected_aggregation = parse_aggregation(aggregation, exchange)
    aggregation_units = aggregation_to_units(selected_aggregation)
    parameters = SignalParameters()
    seconds = INTERVALS[interval]
    first_epoch, end_epoch = resolve_range(interval_seconds=seconds, candles=candles, start=start, end=end)
    signal_bars = await load_signal_bars(
        exchange=exchange, symbol=symbol, seconds=seconds, first_epoch=first_epoch, end_epoch=end_epoch,
        aggregation_units=aggregation_units, parameters=parameters,
        session_timezone=session_timezone, session_start_hour=session_start_hour,
    )
    window_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    found = [signal for signal in await asyncio.to_thread(detect_signals, signal_bars, parameters) if signal.time >= window_start]

    resting: dict[tuple[datetime, int], tuple[Decimal, Decimal]] = {}
    snapshots: dict[datetime, int] = {}
    if any(signal.kind in ("absorption", "liquidity_sweep") for signal in found):
        snapshots, cells, _, _ = await asyncio.to_thread(
            query_heatmap_best,
            exchange=exchange, symbol=symbol,
            slice_seconds=seconds,
            start=datetime.fromtimestamp(first_epoch - seconds, timezone.utc),
            end=datetime.fromtimestamp(end_epoch, timezone.utc),
            aggregation_units=aggregation_units,
        )
        resting = {(slice_start, units): (Decimal(bid), Decimal(ask)) for slice_start, units, bid, ask in cells}

    return {
        "exchange": exchange,
        "symbol": symbol,
        "interval": interval,
        "display_aggregation": decimal_string(selected_aggregation),
        "range": {
            "start": window_start.isoformat(),
            "end": datetime.fromtimestamp(end_epoch, timezone.utc).isoformat(),
            "end_exclusive": True,
        },
        "higher_interval_seconds": HIGHER_TIMEFRAME.get(seconds),
        "parameters": _jsonable({key: getattr(parameters, key) for key in parameters.__dataclass_fields__}),
        "disclaimer": "Descriptive order-flow analytics computed from executed trades and recorded order books; not trading advice and not a forecast.",
        "signals": [
            {
                "kind": signal.kind,
                "direction": signal.direction,
                "time": signal.time.isoformat(),
                "origin_time": signal.origin_time.isoformat() if signal.origin_time else None,
                "price": units_string(signal.price_units),
                "zone_low": units_string(signal.zone_low_units),
                "zone_high": units_string(signal.zone_high_units),
                "provisional": signal.provisional,
                "summary": signal.summary,
                "evidence": _jsonable(signal.evidence),
                "book": _jsonable(_book_evidence(signal, resting, snapshots, aggregation_units, seconds)),
                "mtf": _jsonable(signal.mtf),
            }
            for signal in found
        ],
    }


@router.get("/api/v1/trades/recent")
async def recent_trades(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    limit: int = Query(default=200, ge=1, le=1000),
    end: datetime | None = Query(default=None),
) -> dict[str, object]:
    """Newest executed trades first, for seeding the time & sales tape (before `end` in a replay)."""
    resolve_market(exchange)
    trades = await asyncio.to_thread(
        query_recent_trades, exchange=exchange, symbol=symbol, limit=limit, end=as_utc(end, "end") if end else None
    )
    return {"exchange": exchange, "symbol": symbol, "trades": trades}


@router.get("/api/v1/orderbook/latest")
async def latest_orderbook(
    request: Request,
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    at: datetime | None = Query(default=None),
    rows: str | None = Query(default=None, description="also return the book grouped into rows of this size"),
    row_count: int = Query(default=60, ge=1, le=200),
) -> dict[str, object]:
    """Most recent order book (in memory when this process ingests, else stored): the exact
    top levels, and with `rows` the book grouped into rows of that size. Rows of $1 or more
    come from the full-depth book (live: the local book; replay: the stored $1-row book);
    finer rows from the exact top levels.

    With `at`, the book in force at that moment (a replay), read from storage.
    """
    market = resolve_market(exchange)
    storage = getattr(request.app.state, "storage", None)
    latest = (getattr(storage, "latest_books", None) or {}).get((exchange, symbol))
    if at is not None:
        book = await asyncio.to_thread(query_latest_book, exchange=exchange, symbol=symbol, at=as_utc(at, "at"))
    elif latest is not None:
        book = latest.wire()
    else:
        book = await asyncio.to_thread(query_latest_book, exchange=exchange, symbol=symbol)
    if book is None:
        raise HTTPException(status_code=404, detail="no order book snapshot stored for that time" if at else "no order book snapshot stored yet")
    response: dict[str, object] = {
        "exchange": exchange,
        "symbol": symbol,
        "depth_limit": f"top {market.depth_levels} levels per side",
        "book": book,
    }
    if rows is not None:
        row = parse_aggregation(rows, exchange)
        grouped = None
        feed = (getattr(request.app.state, "feeds", None) or {}).get(exchange)
        local = getattr(feed, "book", None)
        if at is None and local is not None and local.synced:
            # Live: the local full-depth book, at any row size.
            bids, asks = local.grouped(int(row * 100_000_000), row_count)
            amount = lambda units: decimal_string(Decimal(units).scaleb(-8))
            grouped = {"bids": [[amount(p), amount(q)] for p, q in bids], "asks": [[amount(p), amount(q)] for p, q in asks],
                       "source": f"full depth (top {local.max_levels} levels per side)", "event_time": book["event_time"]}
        elif row >= 1 and row % 1 == 0:
            # Replay (or a process that does not ingest): the stored full-depth book in $1 rows.
            stored = await asyncio.to_thread(query_depth_levels, exchange=exchange, symbol=symbol, at=as_utc(at, "at") if at else None)
            if stored is not None:
                event_time, bid_levels, ask_levels = stored
                grouped = {"bids": group_rows(bid_levels, row, row_count, descending=True), "asks": group_rows(ask_levels, row, row_count, descending=False),
                           "source": f"full depth ($1 rows every {settings.binance_depth_store_seconds}s)", "event_time": event_time.isoformat()}
        if grouped is None:
            levels = lambda side: [(Decimal(price), Decimal(quantity)) for price, quantity in book[side]]
            grouped = {"bids": group_rows(levels("bids"), row, row_count, descending=True), "asks": group_rows(levels("asks"), row, row_count, descending=False),
                       "source": f"top {market.depth_levels} levels", "event_time": book["event_time"]}
        response["rows"] = {"row_size": decimal_string(row), **grouped}
    return response


@router.get("/api/v1/heatmap")
async def heatmap(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    aggregation: str = Query(default=str(DEFAULT_DISPLAY_AGGREGATION)),
    slices: int = Query(default=6, ge=1, le=60),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
) -> dict[str, object]:
    """Average resting liquidity per time slice and display price row.

    Each candle is split into `slices` equal time slices. A cell's value is the summed
    resting quantity at that price row across the slice's snapshots, divided by the
    number of snapshots in the slice (a level absent from a snapshot counts as zero).
    Slices use the full-depth book where it was recorded, else the top levels. `prices` is
    the traded OHLC per slice, for drawing the price path over the liquidity map.
    """
    if interval not in INTERVALS:
        raise HTTPException(status_code=422, detail=f"Unsupported interval: {interval}")
    seconds = INTERVALS[interval]
    if seconds % slices:
        raise HTTPException(status_code=422, detail=f"slices must divide the {seconds}s interval evenly")
    slice_seconds = seconds // slices
    selected_aggregation = parse_aggregation(aggregation, exchange)
    aggregation_units = aggregation_to_units(selected_aggregation)
    first_epoch, end_epoch = resolve_range(interval_seconds=seconds, candles=candles, start=start, end=end)
    query_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    query_end = datetime.fromtimestamp(end_epoch, timezone.utc)
    (counts, cells, sources, full_slices), prices = await asyncio.gather(
        asyncio.to_thread(
            query_heatmap_best,
            exchange=exchange, symbol=symbol,
            slice_seconds=slice_seconds,
            start=query_start,
            end=query_end,
            aggregation_units=aggregation_units,
        ),
        asyncio.to_thread(query_bar_stats, exchange=exchange, symbol=symbol, seconds=slice_seconds, start=query_start, end=query_end),
    )
    slice_times = [datetime.fromtimestamp(epoch, timezone.utc) for epoch in range(first_epoch, end_epoch, slice_seconds)]
    slice_index = {time: index for index, time in enumerate(slice_times)}
    return {
        "symbol": symbol,
        "interval": interval,
        "display_aggregation": decimal_string(selected_aggregation),
        "slice_seconds": slice_seconds,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "depth_limit": (
            f"full order book depth (about ±$130) in $1 rows, recorded every {settings.binance_depth_store_seconds}s; "
            f"earlier slices: top {MARKETS[exchange].depth_levels} levels per side"
            if sources["full_depth"] else f"top {MARKETS[exchange].depth_levels} levels per side"
        ),
        "sources": sources,
        # `full`: the slice comes from the full-depth book (else the top levels only).
        "slices": [
            {"time": time.isoformat(), "snapshots": counts.get(time, 0), "full": time in full_slices} for time in slice_times
        ],
        # Traded price path per slice: [slice index, open, high, low, close] (slices with trades).
        "prices": [
            [slice_index[slice_start], decimal_string(open_), decimal_string(high), decimal_string(low), decimal_string(close)]
            for slice_start, (open_, high, low, close, _trades) in sorted(prices.items())
            if slice_start in slice_index
        ],
        # Columnar cells: [slice index, price row, mean resting bid, mean resting ask].
        "cells": [
            [slice_index[slice_start], units_string(price_units), bid, ask]
            for slice_start, price_units, bid, ask in cells
            if slice_start in slice_index
        ],
    }


def resolve_window(interval: str, candles: int, start: datetime | None, end: datetime | None) -> tuple[datetime, datetime]:
    if interval not in INTERVALS:
        raise HTTPException(status_code=422, detail=f"Unsupported interval: {interval}")
    first_epoch, end_epoch = resolve_range(interval_seconds=INTERVALS[interval], candles=candles, start=start, end=end)
    return datetime.fromtimestamp(first_epoch, timezone.utc), datetime.fromtimestamp(end_epoch, timezone.utc)


@router.get("/api/v1/trades/large")
async def large_orders(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    min_quantity: str = Query(default="1"),
    limit: int = Query(default=2000, ge=1, le=10000),
) -> dict[str, object]:
    """Large aggressive orders (fills grouped by timestamp and side) in the footprint window."""
    resolve_market(exchange)
    try:
        threshold = Decimal(min_quantity)
    except (InvalidOperation, ValueError) as exc:
        raise HTTPException(status_code=422, detail="min_quantity must be a decimal") from exc
    if not threshold.is_finite() or threshold <= 0:
        raise HTTPException(status_code=422, detail="min_quantity must be positive")
    query_start, query_end = resolve_window(interval, candles, start, end)
    orders = await asyncio.to_thread(
        query_large_orders, exchange=exchange, symbol=symbol, start=query_start, end=query_end, min_quantity=threshold, limit=limit
    )
    return {
        "symbol": symbol,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "min_quantity": decimal_string(threshold),
        "grouping": "fills with the same event time and aggressor side (no order IDs in the feed)",
        "truncated": len(orders) == limit,
        "orders": orders,
    }


@router.get("/api/v1/feed/gaps")
async def feed_gaps(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    min_gap_seconds: int = Query(default=10, ge=2, le=3600),
) -> dict[str, object]:
    """Feed outages in the window, detected as silences in the order book stream.

    For feeds with trade IDs (Binance) each outage also says whether the trades in it are
    complete (missed trades are backfilled by ID), and exact trade gaps are listed.
    """
    market = resolve_market(exchange)
    query_start, query_end = resolve_window(interval, candles, start, end)
    coverage_start, gaps = await asyncio.to_thread(
        query_feed_gaps, exchange=exchange, symbol=symbol, start=query_start, end=query_end, min_gap_seconds=min_gap_seconds
    )
    trade_gaps: list[tuple[datetime, datetime, int]] = []
    duplicates = None
    if market.trade_ids:
        trade_gaps, duplicates = await asyncio.to_thread(query_trade_id_gaps, exchange=exchange, symbol=symbol, start=query_start, end=query_end)

    def trades_complete(gap_start: datetime, gap_end: datetime) -> bool | None:
        if not market.trade_ids:
            return None
        return not any(before < gap_end and after > gap_start for before, after, _ in trade_gaps)

    return {
        "exchange": exchange,
        "symbol": symbol,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "detection": f"no order book snapshot for >= {min_gap_seconds}s (snapshots normally arrive every ~{market.book_interval_ms} ms)",
        "coverage_start": coverage_start.isoformat() if coverage_start else None,
        "gaps": [
            {
                "start": gap_start.isoformat(),
                "end": gap_end.isoformat(),
                "seconds": round((gap_end - gap_start).total_seconds(), 3),
                "trades_complete": trades_complete(gap_start, gap_end),
            }
            for gap_start, gap_end in gaps
        ],
        "trade_ids": market.trade_ids,
        "trade_gaps": [
            {"start": before.isoformat(), "end": after.isoformat(), "missing_ids": missing} for before, after, missing in trade_gaps
        ],
        "duplicate_trade_ids": duplicates,
    }


@ws_router.websocket("/ws/market")
async def market_socket(ws: WebSocket, symbol: str = settings.symbol, exchange: str = DEFAULT_EXCHANGE, book_rows: str | None = None) -> None:
    # Browsers send cookies and Origin on the WebSocket handshake: require both, so another
    # site cannot open a socket with the user's session (cross-site WebSocket hijacking).
    from .auth import COOKIE, user_for_token

    user = await user_for_token(ws.app.state.pg, ws.cookies.get(COOKIE))
    if user is None or ws.headers.get("origin") != settings.public_origin:
        await ws.close(code=4401 if user is None else 4403)
        return
    await ws.accept()
    redis = Redis.from_url(settings.redis_url, decode_responses=True)
    pubsub = redis.pubsub()
    exchange = exchange if exchange in MARKETS else DEFAULT_EXCHANGE
    symbol = symbol.upper() if symbol.upper() == MARKETS[exchange].symbol else MARKETS[exchange].symbol
    channels = [f"trades:{exchange}:{symbol}", f"book:{exchange}:{symbol}", f"alerts:{user.id}"]
    # The live book grouped at the client's row size (published by the ingesting feed).
    if book_rows is not None:
        try:
            channels.append(f"book:{exchange}:{symbol}:{decimal_string(parse_aggregation(book_rows, exchange))}")
        except HTTPException:
            pass
    async def forward() -> None:
        while True:
            message = await pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
            if message and message.get("data"):
                await ws.send_text(message["data"])
            else:
                await asyncio.sleep(0.02)

    async def watch_disconnect() -> None:
        # The client never sends data; receiving is how a close (or server shutdown) is noticed.
        while True:
            if (await ws.receive())["type"] == "websocket.disconnect":
                return

    tasks: list[asyncio.Task[None]] = []
    try:
        await pubsub.subscribe(*channels)
        await ws.send_json({"type": "subscribed", "channels": channels})
        tasks = [asyncio.create_task(forward()), asyncio.create_task(watch_disconnect())]
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            error = None if task.cancelled() else task.exception()
            if error is not None and not isinstance(error, WebSocketDisconnect):
                raise error
    except WebSocketDisconnect:
        pass
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await pubsub.unsubscribe(*channels)
        await pubsub.aclose()
        await redis.aclose()
