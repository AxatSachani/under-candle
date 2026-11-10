"""Volume profile of any time range, for the chart's range-profile drawings and prior-session
levels: bid and ask volume per display row with POC, value area and delta, exact (the same
rollup minutes plus raw trades at the edges as the session profiles)."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from fastapi import APIRouter, HTTPException, Query

from .api import _utc, decimal_string, parse_aggregation, query_price_profile, resolve_market, serialize_level, units_string
from .encoding import EncodedJSONRoute
from .footprint import DEFAULT_VALUE_AREA_PERCENT, aggregation_to_units, build_profile
from .markets import DEFAULT_EXCHANGE, DEFAULT_SYMBOL
from .sharing import live_shared

router = APIRouter(route_class=EncodedJSONRoute)

MAX_RANGE = timedelta(days=31)
# More rows than a chart can show; a finer row size over a long range is refused, not truncated.
MAX_ROWS = 20_000


@router.get("/api/v1/profile")
@live_shared
async def range_profile(
    start: datetime,
    end: datetime,
    symbol: str = Query(default=DEFAULT_SYMBOL, pattern="^[A-Z0-9]+$"),
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    aggregation: str = Query(default="10"),
    value_area_percent: str = Query(default=str(DEFAULT_VALUE_AREA_PERCENT)),
) -> dict[str, object]:
    """The profile of [start, end) (an end in the future is read up to now; `complete` says
    whether the whole range has happened)."""
    resolve_market(exchange, symbol)
    row = parse_aggregation(aggregation, exchange, symbol)
    try:
        value_area = Decimal(value_area_percent)
    except (InvalidOperation, ValueError) as exc:
        raise HTTPException(status_code=422, detail="value_area_percent must be a decimal") from exc
    if not Decimal("0") < value_area <= Decimal("1"):
        raise HTTPException(status_code=422, detail="value_area_percent must be in (0, 1]")
    start, requested_end = _utc(start), _utc(end)
    if requested_end <= start:
        raise HTTPException(status_code=422, detail="end must be after start")
    if requested_end - start > MAX_RANGE:
        raise HTTPException(status_code=422, detail=f"a range profile covers at most {MAX_RANGE.days} days")
    now = datetime.now(timezone.utc)
    end = min(requested_end, now)
    if end <= start:
        raise HTTPException(status_code=422, detail="the range has not started yet")
    units = aggregation_to_units(row)
    levels = await asyncio.to_thread(query_price_profile, exchange=exchange, symbol=symbol, start=start, end=end, aggregation_units=units)
    if len(levels) > MAX_ROWS:
        raise HTTPException(status_code=422, detail=f"{len(levels)} rows at this row size; choose larger rows for this range")
    profile = build_profile(start, end, levels, price_step_units=units, value_area_percent=value_area)
    return {
        "exchange": exchange, "symbol": symbol, "row_size": decimal_string(row),
        "range": {"start": start.isoformat(), "end": end.isoformat(), "end_exclusive": True},
        "complete": requested_end <= now,
        "volume": decimal_string(profile.volume),
        "delta": decimal_string(sum((level.delta for level in profile.levels), Decimal("0"))),
        "poc": units_string(profile.poc_units), "vah": units_string(profile.vah_units), "val": units_string(profile.val_units),
        "rows": [serialize_level(level) for level in profile.levels],
    }
