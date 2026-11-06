from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import clickhouse_connect
from fastapi import APIRouter, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from redis.asyncio import Redis

from .config import settings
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

router = APIRouter()
PRICE_TICK = Decimal(settings.price_tick)
# Fails at import (i.e. at startup) if PRICE_TICK is invalid or the default row size is not a tick multiple.
DISPLAY_AGGREGATIONS = supported_aggregations(PRICE_TICK)
INTERVALS = {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600}


def price_bucket_sql(expression: str) -> str:
    """SQL for the display row of a Decimal price: floor division on exact 1e-8 units.

    intDiv truncates toward zero, so negative remainders are corrected to match
    footprint.bucket_price_units. Uses the `step_units` query parameter.
    """
    units = f"toInt64({expression} * 100000000)"
    return f"(intDiv({units}, {{step_units:Int64}}) - if(modulo({units}, {{step_units:Int64}}) < 0, 1, 0)) * {{step_units:Int64}}"


PRICE_UNITS_SQL = price_bucket_sql("price")


def client() -> Any:
    return clickhouse_connect.get_client(
        host=settings.clickhouse_host,
        port=settings.clickhouse_port,
        username=settings.clickhouse_user,
        password=settings.clickhouse_password,
        database=settings.clickhouse_database,
    )


def decimal_string(value: Decimal | None) -> str | None:
    if value is None:
        return None
    return format(value.normalize(), "f")


def units_string(value: int | None) -> str | None:
    return decimal_string(units_to_price(value)) if value is not None else None


def parse_aggregation(value: str) -> Decimal:
    try:
        aggregation = Decimal(value)
    except (InvalidOperation, ValueError) as exc:
        raise HTTPException(status_code=422, detail="aggregation must be a decimal") from exc
    if aggregation not in DISPLAY_AGGREGATIONS:
        allowed = [decimal_string(item) for item in DISPLAY_AGGREGATIONS]
        raise HTTPException(
            status_code=422,
            detail={
                "message": f"Unsupported aggregation; row sizes must be whole multiples of the price tick {decimal_string(PRICE_TICK)}",
                "allowed": allowed,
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
    symbol: str,
    seconds: int,
    start: datetime,
    end: datetime,
    aggregation_units: int,
) -> list[tuple[datetime, int, Decimal, Decimal]]:
    """Query only display buckets; ClickHouse never mutates raw trades.

    Price rows use floor division on exact 1e-8 units (intDiv truncates toward zero, so
    negative remainders are corrected), matching footprint.bucket_price_units.
    """
    ch = client()
    sql = f"""
    SELECT
      toStartOfInterval(event_time, INTERVAL {seconds} SECOND) AS bucket,
      {PRICE_UNITS_SQL} AS price_units,
      sumIf(quantity, aggressor_side='SELL') AS bid_qty,
      sumIf(quantity, aggressor_side='BUY') AS ask_qty
    FROM trades
    WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
      AND event_time >= {{start:DateTime64(3, 'UTC')}}
      AND event_time < {{end:DateTime64(3, 'UTC')}}
    GROUP BY bucket, price_units
    ORDER BY bucket, price_units
    """
    try:
        result = ch.query(
            sql,
            parameters={
                "step_units": aggregation_units,
                "symbol": symbol,
                "exchange": settings.exchange,
                "start": start,
                "end": end,
            },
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
    symbol: str,
    start: datetime,
    end: datetime,
    aggregation_units: int,
) -> list[PriceLevel]:
    """Bid/ask volume per display price row over [start, end), summed from raw trades."""
    ch = client()
    sql = f"""
    SELECT
      {PRICE_UNITS_SQL} AS price_units,
      sumIf(quantity, aggressor_side='SELL') AS bid_qty,
      sumIf(quantity, aggressor_side='BUY') AS ask_qty
    FROM trades
    WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
      AND event_time >= {{start:DateTime64(3, 'UTC')}}
      AND event_time < {{end:DateTime64(3, 'UTC')}}
    GROUP BY price_units
    ORDER BY price_units
    """
    try:
        result = ch.query(
            sql,
            parameters={
                "step_units": aggregation_units,
                "symbol": symbol,
                "exchange": settings.exchange,
                "start": start,
                "end": end,
            },
        )
        return [
            PriceLevel(int(price_units), Decimal(str(bid)), Decimal(str(ask)))
            for price_units, bid, ask in result.result_rows
        ]
    finally:
        ch.close()


def query_bar_stats(
    *,
    symbol: str,
    seconds: int,
    start: datetime,
    end: datetime,
) -> dict[datetime, tuple[Decimal, Decimal, Decimal, Decimal, int]]:
    """Per-candle OHLC from exact raw prices plus trade count.

    Open/close use event time; trades sharing the same millisecond have no
    documented sequence, so their relative order is not guaranteed.
    """
    ch = client()
    sql = f"""
    SELECT
      toStartOfInterval(event_time, INTERVAL {seconds} SECOND) AS bucket,
      argMin(price, event_time) AS open,
      max(price) AS high,
      min(price) AS low,
      argMax(price, event_time) AS close,
      count() AS trades
    FROM trades
    WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
      AND event_time >= {{start:DateTime64(3, 'UTC')}}
      AND event_time < {{end:DateTime64(3, 'UTC')}}
    GROUP BY bucket
    ORDER BY bucket
    """
    try:
        result = ch.query(
            sql,
            parameters={"symbol": symbol, "exchange": settings.exchange, "start": start, "end": end},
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


def query_delta(*, symbol: str, start: datetime, end: datetime) -> Decimal:
    """Aggressive buy minus aggressive sell quantity over [start, end)."""
    if end <= start:
        return Decimal("0")
    ch = client()
    try:
        result = ch.query(
            """
            SELECT sumIf(quantity, aggressor_side='BUY') - sumIf(quantity, aggressor_side='SELL')
            FROM trades
            WHERE symbol={symbol:String} AND exchange={exchange:String}
              AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
            """,
            parameters={"symbol": symbol, "exchange": settings.exchange, "start": start, "end": end},
        )
        return Decimal(str(result.result_rows[0][0]))
    finally:
        ch.close()


def query_recent_trades(*, symbol: str, limit: int) -> list[dict[str, object]]:
    ch = client()
    try:
        result = ch.query(
            """
            SELECT event_time, price, quantity, aggressor_side
            FROM trades
            WHERE symbol={symbol:String} AND exchange={exchange:String}
            ORDER BY event_time DESC
            LIMIT {limit:UInt32}
            """,
            parameters={"symbol": symbol, "exchange": settings.exchange, "limit": limit},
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


def query_latest_book(*, symbol: str) -> dict[str, object] | None:
    ch = client()
    try:
        result = ch.query(
            """
            SELECT event_time, bid_prices, bid_quantities, ask_prices, ask_quantities
            FROM orderbook_snapshots
            WHERE symbol={symbol:String} AND exchange={exchange:String}
            ORDER BY event_time DESC
            LIMIT 1
            """,
            parameters={"symbol": symbol, "exchange": settings.exchange},
        )
        if not result.result_rows:
            return None
        event_time, bid_prices, bid_quantities, ask_prices, ask_quantities = result.result_rows[0]
        event_time = event_time if event_time.tzinfo else event_time.replace(tzinfo=timezone.utc)
        return {
            "type": "book",
            "event_time": event_time.isoformat(),
            "exchange": settings.exchange,
            "symbol": symbol,
            "bids": [[decimal_string(Decimal(str(p))), decimal_string(Decimal(str(q)))] for p, q in zip(bid_prices, bid_quantities)],
            "asks": [[decimal_string(Decimal(str(p))), decimal_string(Decimal(str(q)))] for p, q in zip(ask_prices, ask_quantities)],
        }
    finally:
        ch.close()


ROLLUP_SECONDS = 10

HeatmapCells = list[tuple[datetime, int, str, str]]


def _utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def query_heatmap(
    *, symbol: str, slice_seconds: int, start: datetime, end: datetime, aggregation_units: int
) -> tuple[dict[datetime, int], HeatmapCells]:
    """Snapshot counts per time slice, and mean resting bid/ask per (slice, price row).

    The mean (summed quantity / snapshots in the slice, a missing level counting as zero) is
    computed in ClickHouse with banker's rounding to 8 dp. Uses the 10 s rollup tables when
    the slice and range align to 10 s (always true for the API's interval/slice combinations),
    else scans raw snapshots; both produce identical values.
    """
    aligned = (
        slice_seconds % ROLLUP_SECONDS == 0
        and int(start.timestamp()) % ROLLUP_SECONDS == 0
        and int(end.timestamp()) % ROLLUP_SECONDS == 0
        and start.microsecond == 0
        and end.microsecond == 0
    )
    if aligned:
        return query_heatmap_rollup(
            symbol=symbol, slice_seconds=slice_seconds, start=start, end=end, aggregation_units=aggregation_units
        )
    return query_heatmap_raw(symbol=symbol, slice_seconds=slice_seconds, start=start, end=end, aggregation_units=aggregation_units)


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


def query_heatmap_rollup(
    *, symbol: str, slice_seconds: int, start: datetime, end: datetime, aggregation_units: int
) -> tuple[dict[datetime, int], HeatmapCells]:
    window = """
      WHERE symbol={symbol:String} AND exchange={exchange:String}
        AND bucket >= toDateTime({start:DateTime64(3, 'UTC')}, 'UTC') AND bucket < toDateTime({end:DateTime64(3, 'UTC')}, 'UTC')
    """
    counts_sql = f"""
      SELECT toStartOfInterval(bucket, INTERVAL {slice_seconds} SECOND) AS slice, sum(snapshots) AS n
      FROM orderbook_snapshots_10s {window}
      GROUP BY slice
    """
    levels_sql = f"""
      SELECT toStartOfInterval(bucket, INTERVAL {slice_seconds} SECOND) AS slice, toString(side) AS side, price, quantity_sum AS quantity
      FROM orderbook_levels_10s {window}
    """
    parameters = {"step_units": aggregation_units, "symbol": symbol, "exchange": settings.exchange, "start": start, "end": end}
    return _run_heatmap(counts_sql, levels_sql, slice_seconds, parameters)


def query_heatmap_raw(
    *, symbol: str, slice_seconds: int, start: datetime, end: datetime, aggregation_units: int
) -> tuple[dict[datetime, int], HeatmapCells]:
    window = """
      WHERE symbol={symbol:String} AND exchange={exchange:String}
        AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
    """
    counts_sql = f"""
      SELECT toStartOfInterval(event_time, INTERVAL {slice_seconds} SECOND) AS slice, count() AS n
      FROM orderbook_snapshots {window}
      GROUP BY slice
    """
    side_sql = """
      SELECT toStartOfInterval(event_time, INTERVAL {slice_seconds} SECOND) AS slice, '{side}' AS side,
             level.1 AS price, level.2 AS quantity
      FROM orderbook_snapshots
      ARRAY JOIN arrayZip({prices}, {quantities}) AS level
      {window}
    """
    levels_sql = (
        side_sql.format(slice_seconds=slice_seconds, side="bid", prices="bid_prices", quantities="bid_quantities", window=window)
        + " UNION ALL "
        + side_sql.format(slice_seconds=slice_seconds, side="ask", prices="ask_prices", quantities="ask_quantities", window=window)
    )
    parameters = {"step_units": aggregation_units, "symbol": symbol, "exchange": settings.exchange, "start": start, "end": end}
    return _run_heatmap(counts_sql, levels_sql, slice_seconds, parameters)


def query_large_orders(
    *, symbol: str, start: datetime, end: datetime, min_quantity: Decimal, limit: int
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
                "symbol": symbol, "exchange": settings.exchange, "start": start, "end": end,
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
    *, symbol: str, start: datetime, end: datetime, min_gap_seconds: int
) -> tuple[datetime | None, list[tuple[datetime, datetime]]]:
    """Periods inside [start, end) with no order book snapshot for at least min_gap_seconds.

    Snapshots normally arrive every ~200 ms, so a long silence means the feed (or this
    machine) was offline, not that the market was quiet. Also returns when book recording
    began: gaps before that cannot be detected this way.
    """
    ch = client()
    parameters = {"symbol": symbol, "exchange": settings.exchange, "start": start, "end": end, "gap_ms": min_gap_seconds * 1000}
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


@router.get("/api/v1/market/status")
async def market_status() -> dict[str, object]:
    return {
        "provider": "COINSWITCH",
        "exchange": settings.exchange,
        "symbol": settings.symbol,
        "price_tick": settings.price_tick,
        "price_tick_verified": False,
        "trade_side_source": "buyer_is_maker",
        "display_aggregation_default": decimal_string(DEFAULT_DISPLAY_AGGREGATION),
        "display_aggregations": [decimal_string(item) for item in DISPLAY_AGGREGATIONS],
        "display_aggregation_rule": "whole multiples of price_tick",
    }


@router.get("/api/v1/feed/status")
async def feed_status(request: Request) -> dict[str, object]:
    """Ingestion health: feed connection and counters, plus storage queue and insert state."""
    feed = getattr(request.app.state, "feed", None)
    storage = getattr(request.app.state, "storage", None)
    return {
        "ingest_enabled": settings.ingest_enabled,
        "exactly_once": False,
        "gap_recovery": False,
        "feed": feed.status() if feed else None,
        "storage": storage.status() if storage else None,
    }


async def build_footprint_bars(
    *,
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
    """Bars for [first_epoch, end_epoch) with OHLC stats and session-anchored CVD per bar."""
    query_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    query_end = datetime.fromtimestamp(end_epoch, timezone.utc)
    rows, bar_stats = await asyncio.gather(
        asyncio.to_thread(
            query_aggregated_rows,
            symbol=symbol,
            seconds=seconds,
            start=query_start,
            end=query_end,
            aggregation_units=aggregation_units,
        ),
        asyncio.to_thread(
            query_bar_stats,
            symbol=symbol,
            seconds=seconds,
            start=query_start,
            end=query_end,
        ),
    )

    grouped: dict[datetime, list[PriceLevel]] = {}
    for bucket, price_units, bid, ask in rows:
        grouped.setdefault(bucket, []).append(PriceLevel(price_units, bid, ask))

    bars: list[FootprintBar] = []
    for epoch in range(first_epoch, end_epoch, seconds):
        bucket = datetime.fromtimestamp(epoch, timezone.utc)
        bars.append(
            build_bar(
                bucket,
                grouped.get(bucket, ()),
                price_step_units=aggregation_units,
                imbalance_ratio=imbalance_ratio,
                stacked_minimum=stacked_minimum,
                value_area_percent=value_area_percent,
            )
        )

    # Cumulative volume delta anchored at each session start: the delta traded between the
    # session start and the first loaded bar of that session, plus each bar's delta.
    bar_sessions = [session_start_for(bar.start, session_timezone, session_start_hour) for bar in bars]
    first_bar_of_session: dict[datetime, datetime] = {}
    for bar, session_start in zip(bars, bar_sessions):
        first_bar_of_session.setdefault(session_start, bar.start)
    opening_deltas = await asyncio.gather(
        *(
            asyncio.to_thread(query_delta, symbol=symbol, start=session_start, end=first_start)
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
    selected_aggregation = parse_aggregation(aggregation)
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
        symbol=symbol,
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
                symbol=symbol,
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
        "symbol": symbol,
        "interval": interval,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "price_tick": settings.price_tick,
        "price_tick_verified": False,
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
        },
        "bars": [
            {**serialize_bar(bar, bar_stats.get(bar.start), cvd), "session_start": session_start.isoformat()}
            for bar, cvd, session_start in zip(bars, session_cvds, bar_sessions)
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


@router.get("/api/v1/signals")
async def signals(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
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
    selected_aggregation = parse_aggregation(aggregation)
    aggregation_units = aggregation_to_units(selected_aggregation)
    parameters = SignalParameters()
    seconds = INTERVALS[interval]
    first_epoch, end_epoch = resolve_range(interval_seconds=seconds, candles=candles, start=start, end=end)
    warmup = (parameters.lookback_bars + parameters.trapped_confirm_bars) * seconds
    bars, bar_stats, session_cvds, bar_sessions = await build_footprint_bars(
        symbol=symbol,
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
    now = datetime.now(timezone.utc)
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
    window_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    found = [signal for signal in detect_signals(signal_bars, parameters) if signal.time >= window_start]

    resting: dict[tuple[datetime, int], tuple[Decimal, Decimal]] = {}
    snapshots: dict[datetime, int] = {}
    if any(signal.kind in ("absorption", "liquidity_sweep") for signal in found):
        snapshots, cells = await asyncio.to_thread(
            query_heatmap,
            symbol=symbol,
            slice_seconds=seconds,
            start=datetime.fromtimestamp(first_epoch - seconds, timezone.utc),
            end=datetime.fromtimestamp(end_epoch, timezone.utc),
            aggregation_units=aggregation_units,
        )
        resting = {(slice_start, units): (Decimal(bid), Decimal(ask)) for slice_start, units, bid, ask in cells}

    return {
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
    limit: int = Query(default=200, ge=1, le=1000),
) -> dict[str, object]:
    """Newest executed trades first, for seeding the time & sales tape."""
    trades = await asyncio.to_thread(query_recent_trades, symbol=symbol, limit=limit)
    return {"symbol": symbol, "trades": trades}


@router.get("/api/v1/orderbook/latest")
async def latest_orderbook(
    request: Request, symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$")
) -> dict[str, object]:
    """Most recent full order book snapshot (in memory when this process ingests, else stored)."""
    storage = getattr(request.app.state, "storage", None)
    latest = getattr(storage, "latest_book", None)
    if latest is not None and latest.symbol == symbol:
        book = latest.wire()
    else:
        book = await asyncio.to_thread(query_latest_book, symbol=symbol)
    if book is None:
        raise HTTPException(status_code=404, detail="no order book snapshot stored yet")
    return {"symbol": symbol, "depth_limit": "top 25 levels per side as published by the exchange", "book": book}


@router.get("/api/v1/heatmap")
async def heatmap(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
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
    Only the levels the exchange publishes (top 25 per side) are visible.
    """
    if interval not in INTERVALS:
        raise HTTPException(status_code=422, detail=f"Unsupported interval: {interval}")
    seconds = INTERVALS[interval]
    if seconds % slices:
        raise HTTPException(status_code=422, detail=f"slices must divide the {seconds}s interval evenly")
    slice_seconds = seconds // slices
    selected_aggregation = parse_aggregation(aggregation)
    aggregation_units = aggregation_to_units(selected_aggregation)
    first_epoch, end_epoch = resolve_range(interval_seconds=seconds, candles=candles, start=start, end=end)
    query_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    query_end = datetime.fromtimestamp(end_epoch, timezone.utc)
    counts, cells = await asyncio.to_thread(
        query_heatmap,
        symbol=symbol,
        slice_seconds=slice_seconds,
        start=query_start,
        end=query_end,
        aggregation_units=aggregation_units,
    )
    slice_times = [datetime.fromtimestamp(epoch, timezone.utc) for epoch in range(first_epoch, end_epoch, slice_seconds)]
    slice_index = {time: index for index, time in enumerate(slice_times)}
    return {
        "symbol": symbol,
        "interval": interval,
        "display_aggregation": decimal_string(selected_aggregation),
        "slice_seconds": slice_seconds,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "depth_limit": "top 25 levels per side as published by the exchange",
        "slices": [
            {"time": time.isoformat(), "snapshots": counts.get(time, 0)} for time in slice_times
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
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    min_quantity: str = Query(default="1"),
    limit: int = Query(default=2000, ge=1, le=10000),
) -> dict[str, object]:
    """Large aggressive orders (fills grouped by timestamp and side) in the footprint window."""
    try:
        threshold = Decimal(min_quantity)
    except (InvalidOperation, ValueError) as exc:
        raise HTTPException(status_code=422, detail="min_quantity must be a decimal") from exc
    if not threshold.is_finite() or threshold <= 0:
        raise HTTPException(status_code=422, detail="min_quantity must be positive")
    query_start, query_end = resolve_window(interval, candles, start, end)
    orders = await asyncio.to_thread(
        query_large_orders, symbol=symbol, start=query_start, end=query_end, min_quantity=threshold, limit=limit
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
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    min_gap_seconds: int = Query(default=10, ge=2, le=3600),
) -> dict[str, object]:
    """Feed outages in the window, detected as silences in the ~5/s order book stream."""
    query_start, query_end = resolve_window(interval, candles, start, end)
    coverage_start, gaps = await asyncio.to_thread(
        query_feed_gaps, symbol=symbol, start=query_start, end=query_end, min_gap_seconds=min_gap_seconds
    )
    return {
        "symbol": symbol,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "detection": f"no order book snapshot for >= {min_gap_seconds}s (snapshots normally arrive every ~200 ms)",
        "coverage_start": coverage_start.isoformat() if coverage_start else None,
        "gaps": [
            {"start": gap_start.isoformat(), "end": gap_end.isoformat(), "seconds": round((gap_end - gap_start).total_seconds(), 3)}
            for gap_start, gap_end in gaps
        ],
    }


@router.websocket("/ws/market")
async def market_socket(ws: WebSocket, symbol: str = settings.symbol) -> None:
    await ws.accept()
    redis = Redis.from_url(settings.redis_url, decode_responses=True)
    pubsub = redis.pubsub()
    channels = [f"trades:{settings.exchange}:{symbol.upper()}", f"book:{settings.exchange}:{symbol.upper()}"]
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
