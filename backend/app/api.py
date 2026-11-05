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
    session_start_for,
    supported_aggregations,
    units_to_price,
)

router = APIRouter()
PRICE_TICK = Decimal(settings.price_tick)
# Fails at import (i.e. at startup) if PRICE_TICK is invalid or the default row size is not a tick multiple.
DISPLAY_AGGREGATIONS = supported_aggregations(PRICE_TICK)
INTERVALS = {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600}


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
      (intDiv(toInt64(price * 100000000), {{step_units:Int64}})
       - if(modulo(toInt64(price * 100000000), {{step_units:Int64}}) < 0, 1, 0)) * {{step_units:Int64}} AS price_units,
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
        return [
            (
                bucket.astimezone(timezone.utc)
                if bucket.tzinfo is not None
                else bucket.replace(tzinfo=timezone.utc),
                int(price_units),
                Decimal(str(bid)),
                Decimal(str(ask)),
            )
            for bucket, price_units, bid, ask in result.result_rows
        ]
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
    sql = """
    SELECT
      (intDiv(toInt64(price * 100000000), {step_units:Int64})
       - if(modulo(toInt64(price * 100000000), {step_units:Int64}) < 0, 1, 0)) * {step_units:Int64} AS price_units,
      sumIf(quantity, aggressor_side='SELL') AS bid_qty,
      sumIf(quantity, aggressor_side='BUY') AS ask_qty
    FROM trades
    WHERE symbol={symbol:String} AND exchange={exchange:String}
      AND event_time >= {start:DateTime64(3, 'UTC')}
      AND event_time < {end:DateTime64(3, 'UTC')}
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
    bar: FootprintBar, stats: tuple[Decimal, Decimal, Decimal, Decimal, int] | None = None
) -> dict[str, object]:
    open_, high, low, close, trades = stats if stats else (None, None, None, None, 0)
    return {
        "time": bar.start.isoformat(),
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
                imbalance_ratio=selected_ratio,
                stacked_minimum=stacked_minimum,
                value_area_percent=selected_value_area,
            )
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
        },
        "bars": [serialize_bar(bar, bar_stats.get(bar.start)) for bar in bars],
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


@router.websocket("/ws/market")
async def market_socket(ws: WebSocket, symbol: str = settings.symbol) -> None:
    await ws.accept()
    redis = Redis.from_url(settings.redis_url, decode_responses=True)
    pubsub = redis.pubsub()
    channel = f"trades:{settings.exchange}:{symbol.upper()}"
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
        await pubsub.subscribe(channel)
        await ws.send_json({"type": "subscribed", "channel": channel})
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
        await pubsub.unsubscribe(channel)
        await pubsub.aclose()
        await redis.aclose()
