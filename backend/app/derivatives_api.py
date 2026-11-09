"""Liquidations, open interest and funding for the terminal, per candle of the chart's window.

The data is recorded by providers/binance_derivatives.py. Every response says what it covers:
Binance reports at most one liquidation per symbol per second and keeps no liquidation history,
so liquidation totals are a lower bound and empty for times the recorder was down.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any

from fastapi import APIRouter, Query

from .api import INTERVALS, _utc, client, decimal_string, resolve_market, resolve_window
from .config import settings
from .encoding import EncodedJSONRoute
from .markets import DEFAULT_EXCHANGE, DEFAULT_SYMBOL
from .sharing import live_shared

router = APIRouter(route_class=EncodedJSONRoute)

LIQUIDATION_COVERAGE = (
    "Binance reports at most one liquidation per market per second (the latest in each second) and "
    "keeps no history of them: totals are a lower bound, and nothing is shown for times the recorder was down."
)


def _bucket(seconds: int) -> str:
    return f"toStartOfInterval(event_time, toIntervalSecond({int(seconds)}))"


def query_liquidations(*, exchange: str, symbol: str, start: datetime, end: datetime, seconds: int, min_usd: Decimal, limit: int, ch: Any = None):
    """(liquidations newest first, per-candle totals). SELL = longs liquidated, BUY = shorts."""
    ch = ch or client()
    parameters = {"exchange": exchange, "symbol": symbol, "start": start, "end": end, "min_usd": min_usd, "limit": limit}
    where = "exchange = {exchange:String} AND symbol = {symbol:String} AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}"
    orders = ch.query(
        f"""SELECT event_time, side, avg_price, quantity FROM liquidations
            WHERE {where} AND avg_price * quantity >= {{min_usd:Decimal(38, 8)}}
            ORDER BY event_time DESC LIMIT {{limit:UInt32}}""",
        parameters=parameters,
    ).result_rows
    bars = ch.query(
        f"""SELECT {_bucket(seconds)} AS bucket,
                   sumIf(quantity, side = 'SELL'), sumIf(quantity, side = 'BUY'),
                   sumIf(avg_price * quantity, side = 'SELL'), sumIf(avg_price * quantity, side = 'BUY'),
                   countIf(side = 'SELL'), countIf(side = 'BUY')
            FROM liquidations WHERE {where} GROUP BY bucket ORDER BY bucket""",
        parameters=parameters,
    ).result_rows
    return orders, bars


def query_derivatives(*, exchange: str, symbol: str, start: datetime, end: datetime, seconds: int, ch: Any = None):
    """Per candle: the last open interest, mark, index and funding rate seen in it; the open
    interest just before the window (for the first candle's change); settlements in the window."""
    ch = ch or client()
    parameters = {"exchange": exchange, "symbol": symbol, "start": start, "end": end, "before": start - timedelta(days=1)}
    where = "exchange = {exchange:String} AND symbol = {symbol:String} AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}"
    interest = ch.query(
        f"SELECT {_bucket(seconds)} AS bucket, argMax(open_interest, event_time) FROM open_interest WHERE {where} GROUP BY bucket ORDER BY bucket",
        parameters=parameters,
    ).result_rows
    before = ch.query(
        """SELECT argMax(open_interest, event_time), count() FROM open_interest
           WHERE exchange = {exchange:String} AND symbol = {symbol:String}
             AND event_time >= {before:DateTime64(3, 'UTC')} AND event_time < {start:DateTime64(3, 'UTC')}""",
        parameters=parameters,
    ).result_rows[0]
    marks = ch.query(
        f"""SELECT {_bucket(seconds)} AS bucket, argMax(mark_price, event_time), argMax(index_price, event_time),
                   argMax(funding_rate, event_time), argMax(next_funding_time, event_time)
            FROM mark_prices WHERE {where} GROUP BY bucket ORDER BY bucket""",
        parameters=parameters,
    ).result_rows
    settlements = ch.query(
        f"SELECT event_time, argMax(funding_rate, event_time), argMax(mark_price, event_time) FROM funding_settlements WHERE {where} GROUP BY event_time ORDER BY event_time",
        parameters=parameters,
    ).result_rows
    return interest, (before[0] if before[1] else None), marks, settlements


@router.get("/api/v1/liquidations")
@live_shared
async def liquidations(
    symbol: str = Query(default=DEFAULT_SYMBOL, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=100, ge=1, le=2000),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    min_usd: Decimal = Query(default=Decimal("0"), ge=0),
    limit: int = Query(default=2000, ge=1, le=10000),
) -> dict[str, object]:
    """Liquidations in the chart window: each order (newest first, at least min_usd in value) and
    totals per candle. "long" is longs liquidated (forced sells), "short" shorts (forced buys)."""
    resolve_market(exchange, symbol)
    query_start, query_end = resolve_window(interval, candles, start, end)
    orders, bars = await asyncio.to_thread(
        query_liquidations, exchange=exchange, symbol=symbol, start=query_start, end=query_end, seconds=INTERVALS[interval], min_usd=min_usd, limit=limit,
    )
    return {
        "exchange": exchange, "symbol": symbol, "interval": interval,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "coverage": LIQUIDATION_COVERAGE,
        "liquidations": [
            {"event_time": _utc(when).isoformat(), "side": side, "liquidated": "long" if side == "SELL" else "short", "price": decimal_string(price), "quantity": decimal_string(quantity)}
            for when, side, price, quantity in orders
        ],
        "bars": [
            {"time": _utc(bucket).isoformat(), "long_quantity": decimal_string(long_qty), "short_quantity": decimal_string(short_qty),
             "long_usd": decimal_string(long_usd), "short_usd": decimal_string(short_usd), "long_count": int(long_count), "short_count": int(short_count)}
            for bucket, long_qty, short_qty, long_usd, short_usd, long_count, short_count in bars
        ],
    }


@router.get("/api/v1/derivatives")
@live_shared
async def derivatives(
    symbol: str = Query(default=DEFAULT_SYMBOL, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=100, ge=1, le=2000),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
) -> dict[str, object]:
    """Open interest, mark and index price, funding per candle of the window, and settlements.
    A candle without a reading is absent (open interest before the live polling started is
    known every 5 minutes only)."""
    resolve_market(exchange, symbol)
    query_start, query_end = resolve_window(interval, candles, start, end)
    interest, before, marks, settlements = await asyncio.to_thread(
        query_derivatives, exchange=exchange, symbol=symbol, start=query_start, end=query_end, seconds=INTERVALS[interval],
    )
    # ClickHouse returns these without a timezone; every time leaves here explicitly in UTC.
    by_time: dict[datetime, dict[str, object]] = {}
    for bucket, value in interest:
        bucket = _utc(bucket)
        by_time.setdefault(bucket, {"time": bucket.isoformat()})["open_interest"] = decimal_string(value)
    for bucket, mark, index, rate, next_funding in marks:
        bucket = _utc(bucket)
        row = by_time.setdefault(bucket, {"time": bucket.isoformat()})
        row.update({"mark_price": decimal_string(mark), "index_price": decimal_string(index), "funding_rate": decimal_string(rate), "next_funding_time": _utc(next_funding).isoformat()})
    return {
        "exchange": exchange, "symbol": symbol, "interval": interval,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "open_interest_before": decimal_string(before),
        "bars": [by_time[bucket] for bucket in sorted(by_time)],
        "settlements": [{"time": _utc(when).isoformat(), "funding_rate": decimal_string(rate), "mark_price": decimal_string(mark)} for when, rate, mark in settlements],
    }
