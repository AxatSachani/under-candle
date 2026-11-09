"""Liquidations, open interest, funding, spot vs perpetual CVD and pulled walls for the terminal,
in the chart's window.

The data is recorded by providers/binance_derivatives.py. Every response says what it covers:
Binance reports at most one liquidation per symbol per second and keeps no liquidation history,
so liquidation totals are a lower bound and empty for times the recorder was down.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from fastapi import APIRouter, Query

from .api import INTERVALS, RAW_EDGES, ROLLUP_MINUTES, _utc, client, decimal_string, resolve_market, resolve_window, rollup_split
from .config import settings
from .encoding import EncodedJSONRoute
from .markets import DEFAULT_EXCHANGE, DEFAULT_SYMBOL, SPOT_EXCHANGE
from .providers.pulled_walls import RULES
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


def query_flow(*, exchanges: tuple[str, ...], symbol: str, start: datetime, end: datetime, seconds: int, ch: Any = None) -> list[tuple[str, datetime, Decimal, Decimal]]:
    """(exchange, candle, sold, bought) aggressive volume per candle over [start, end): whole
    minutes from footprint_1m, edge minutes from raw trades, summed exactly (as the footprint)."""
    ch = ch or client()
    m0, m1 = rollup_split(start, end)
    rows = ch.query(
        f"""
        SELECT exchange, bucket, sum(sold), sum(bought) FROM (
          SELECT exchange, toDateTime(toStartOfInterval(minute, INTERVAL {int(seconds)} SECOND), 'UTC') AS bucket, sum(bid_qty) AS sold, sum(ask_qty) AS bought
          FROM footprint_1m
          WHERE symbol = {{symbol:String}} AND exchange IN {{exchanges:Array(String)}} AND {ROLLUP_MINUTES}
          GROUP BY exchange, bucket
          UNION ALL
          SELECT exchange, toDateTime(toStartOfInterval(event_time, INTERVAL {int(seconds)} SECOND), 'UTC') AS bucket,
                 toDecimal128(sumIf(quantity, aggressor_side = 'SELL'), 8) AS sold, toDecimal128(sumIf(quantity, aggressor_side = 'BUY'), 8) AS bought
          FROM trades
          WHERE symbol = {{symbol:String}} AND exchange IN {{exchanges:Array(String)}} AND {RAW_EDGES}
          GROUP BY exchange, bucket
        )
        GROUP BY exchange, bucket ORDER BY bucket
        """,
        parameters={"symbol": symbol, "exchanges": list(exchanges), "start": start, "end": end, "m0": m0, "m1": m1},
    ).result_rows
    return [(exchange, _utc(bucket), Decimal(sold), Decimal(bought)) for exchange, bucket, sold, bought in rows]


def query_spot_since(*, symbol: str, ch: Any = None) -> datetime | None:
    """When the spot reference series begins (it is recorded from when the spot feed started)."""
    ch = ch or client()
    row = ch.query("SELECT min(event_time), count() FROM trades WHERE exchange = {exchange:String} AND symbol = {symbol:String}",
                   parameters={"exchange": SPOT_EXCHANGE, "symbol": symbol}).result_rows[0]
    return _utc(row[0]) if row[1] else None


def spot_perp_rows(flow: list[tuple[str, datetime, Decimal, Decimal]], before: list[tuple[str, datetime, Decimal, Decimal]], perp: str, spot_since: datetime | None) -> list[dict[str, object]]:
    """Per candle: each venue's delta and volume, and its CVD since 00:00 UTC (the session),
    starting from the delta already traded that session before the window. Spot values are null
    before the spot series begins; on the day it began, spot CVD counts from then."""
    cvd = {perp: Decimal(0), SPOT_EXCHANGE: Decimal(0)}
    for exchange, _, sold, bought in before:
        cvd[exchange] += bought - sold
    candles: dict[datetime, dict[str, tuple[Decimal, Decimal]]] = {}
    for exchange, bucket, sold, bought in flow:
        candles.setdefault(bucket, {})[exchange] = (sold, bought)
    rows: list[dict[str, object]] = []
    day = None
    for bucket in sorted(candles):
        if day is not None and bucket.date() != day:
            cvd = {perp: Decimal(0), SPOT_EXCHANGE: Decimal(0)}
        day = bucket.date()
        row: dict[str, object] = {"time": bucket.isoformat()}
        for exchange, prefix in ((perp, "perp"), (SPOT_EXCHANGE, "spot")):
            sold, bought = candles[bucket].get(exchange, (Decimal(0), Decimal(0)))
            cvd[exchange] += bought - sold
            # A candle has spot data only if it starts at or after the first recorded spot trade
            # (the candle in which recording began is partial and is left out).
            known = exchange == perp or (spot_since is not None and bucket >= spot_since)
            row[f"{prefix}_delta"] = decimal_string(bought - sold) if known else None
            row[f"{prefix}_volume"] = decimal_string(bought + sold) if known else None
            row[f"{prefix}_cvd"] = decimal_string(cvd[exchange]) if known else None
        rows.append(row)
    return rows


@router.get("/api/v1/cvd/spot-perp")
@live_shared
async def spot_perp_cvd(
    symbol: str = Query(default=DEFAULT_SYMBOL, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=100, ge=1, le=2000),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
) -> dict[str, object]:
    """Aggressive buying minus selling per candle on the perpetual and on Binance spot for the
    same symbol, with each one's CVD since 00:00 UTC. Every candle of the window is present (a
    candle without trades has zero delta), so the two lines can be compared candle by candle."""
    resolve_market(exchange, symbol)
    query_start, query_end = resolve_window(interval, candles, start, end)
    seconds = INTERVALS[interval]
    session_start = datetime(query_start.year, query_start.month, query_start.day, tzinfo=timezone.utc)
    venues = (exchange, SPOT_EXCHANGE)
    flow, before, since = await asyncio.gather(
        asyncio.to_thread(query_flow, exchanges=venues, symbol=symbol, start=query_start, end=query_end, seconds=seconds),
        asyncio.to_thread(query_flow, exchanges=venues, symbol=symbol, start=session_start, end=query_start, seconds=86_400) if session_start < query_start else asyncio.sleep(0, []),
        asyncio.to_thread(query_spot_since, symbol=symbol),
    )
    # Every candle of the window, with or without trades.
    grid = [(exchange, query_start + timedelta(seconds=seconds * index), Decimal(0), Decimal(0)) for index in range(int((query_end - query_start).total_seconds()) // seconds + 1)
            if query_start + timedelta(seconds=seconds * index) < query_end]
    return {
        "exchange": exchange, "symbol": symbol, "interval": interval, "spot_exchange": SPOT_EXCHANGE,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "spot_since": since.isoformat() if since else None,
        "bars": spot_perp_rows(grid + flow, before, exchange, since),
    }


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


PULLED_WALL_COVERAGE = (
    "Detected live by the recorder from its full local order book and the trades: nothing is detected for times the recorder "
    "was down or its book was rebuilding, and only within the depth the book keeps (about 20 bps from the price on BTCUSDT). "
    "A pulled wall is evidence, not a verdict: spoofing and a trader changing their mind look the same."
)


def query_pulled_walls(*, exchange: str, symbol: str, start: datetime, end: datetime, limit: int, rules: str = RULES.version, ch: Any = None) -> list[tuple]:
    """Pulled walls found under `rules` (the current rule version) in the window, oldest first
    (sql/010). Events from earlier thresholds stay stored but are not mixed in."""
    ch = ch or client()
    return ch.query(
        """SELECT event_time, side, row_price, row_size, size_before, size_after, rested_ms, distance_bps, formed_distance_bps, traded, mid_price, rules
           FROM pulled_walls
           WHERE exchange = {exchange:String} AND symbol = {symbol:String} AND rules = {rules:String}
             AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
           ORDER BY event_time DESC LIMIT {limit:UInt32}""",
        parameters={"exchange": exchange, "symbol": symbol, "start": start, "end": end, "limit": limit, "rules": rules},
    ).result_rows[::-1]


@router.get("/api/v1/pulled-walls")
@live_shared
async def pulled_walls(
    symbol: str = Query(default=DEFAULT_SYMBOL, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=100, ge=1, le=2000),
    start: datetime | None = Query(default=None),
    end: datetime | None = Query(default=None),
    limit: int = Query(default=2000, ge=1, le=10000),
) -> dict[str, object]:
    """Large resting orders pulled as price approached them, in the chart window (the newest
    `limit`, oldest first), each with its evidence. Fields match the live pull: messages."""
    resolve_market(exchange, symbol)
    query_start, query_end = resolve_window(interval, candles, start, end)
    rows = await asyncio.to_thread(query_pulled_walls, exchange=exchange, symbol=symbol, start=query_start, end=query_end, limit=limit)
    return {
        "exchange": exchange, "symbol": symbol, "interval": interval,
        "range": {"start": query_start.isoformat(), "end": query_end.isoformat(), "end_exclusive": True},
        "coverage": PULLED_WALL_COVERAGE,
        "pulled_walls": [
            {"event_time": _utc(when).isoformat(), "side": side, "row_price": decimal_string(row_price), "row_size": decimal_string(row_size),
             "size_before": decimal_string(before), "size_after": decimal_string(after), "rested_ms": int(rested),
             "distance_bps": round(float(distance), 2), "formed_distance_bps": round(float(formed), 2), "traded": decimal_string(traded),
             "mid_price": decimal_string(mid), "rules": rules}
            for when, side, row_price, row_size, before, after, rested, distance, formed, traded, mid, rules in rows
        ],
    }
