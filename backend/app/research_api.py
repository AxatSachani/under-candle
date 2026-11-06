"""Research endpoints: signal outcome statistics and the rule-based backtest (Phase 5)."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from . import api
from .footprint import aggregation_to_units
from .markets import DEFAULT_EXCHANGE, Market
from .research import (
    BacktestTrade,
    StrategyRules,
    Tick,
    breakdown,
    run_backtest,
    signal_outcomes,
    summarize,
)
from .signals import SignalParameters, detect_signals

router = APIRouter()

MAX_RESEARCH_BARS = 20_000
MAX_TRADES_RETURNED = 2_000
DISCLAIMER = (
    "Research on stored history only. Past results in a small sample do not predict future results; "
    "this is not trading advice and the platform places no orders."
)
SIGNAL_KINDS = ("absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence")


class ClickHousePriceSource:
    """PriceSource over stored trades for one market (see research.PriceSource)."""

    # Thresholds that no trade can reach, for an unused side of first_cross.
    NEVER_BELOW = Decimal("-1")
    NEVER_ABOVE = Decimal("999999999999")

    def __init__(self, market: Market):
        self.market = market
        self.ch = api.client()
        self.queries = 0

    def _query(self, sql: str, **parameters: Any) -> list[tuple]:
        self.queries += 1
        return self.ch.query(
            sql, parameters={"exchange": self.market.exchange, "symbol": self.market.symbol, **parameters}
        ).result_rows

    WHERE = "exchange = {exchange:String} AND symbol = {symbol:String}"

    def first_tick(self, start: datetime, end: datetime) -> Tick | None:
        rows = self._query(
            f"""
            WITH (SELECT min(event_time) FROM trades WHERE {self.WHERE}
                    AND event_time >= {{start:DateTime64(3, 'UTC')}} AND event_time < {{end:DateTime64(3, 'UTC')}}) AS first
            SELECT first, min(price), max(price), count() FROM trades WHERE {self.WHERE} AND event_time = first
            """,
            start=start, end=end,
        )
        first, low, high, count = rows[0]
        return Tick(api._utc(first), Decimal(str(low)), Decimal(str(high))) if count else None

    def first_cross(self, start, end, *, at_or_below=None, at_or_above=None):
        rows = self._query(
            f"""
            SELECT minIf(event_time, price <= {{below:Decimal(20, 8)}}), countIf(price <= {{below:Decimal(20, 8)}}),
                   minIf(event_time, price >= {{above:Decimal(20, 8)}}), countIf(price >= {{above:Decimal(20, 8)}})
            FROM trades
            WHERE {self.WHERE} AND event_time >= {{start:DateTime64(3, 'UTC')}} AND event_time < {{end:DateTime64(3, 'UTC')}}
            """,
            start=start, end=end,
            below=self.NEVER_BELOW if at_or_below is None else at_or_below,
            above=self.NEVER_ABOVE if at_or_above is None else at_or_above,
        )
        below_time, below_count, above_time, above_count = rows[0]
        return (api._utc(below_time) if below_count else None, api._utc(above_time) if above_count else None)

    def tick_at(self, time: datetime) -> Tick:
        low, high = self._query(
            f"SELECT min(price), max(price) FROM trades WHERE {self.WHERE} AND event_time = {{time:DateTime64(3, 'UTC')}}",
            time=time,
        )[0]
        return Tick(time, Decimal(str(low)), Decimal(str(high)))

    def extremes(self, start, end):
        low, high = self._query(
            f"""
            SELECT min(price), max(price) FROM trades
            WHERE {self.WHERE} AND event_time >= {{start:DateTime64(3, 'UTC')}} AND event_time <= {{end:DateTime64(3, 'UTC')}}
            """,
            start=start, end=end,
        )[0]
        return Decimal(str(low)), Decimal(str(high))

    def close(self) -> None:
        self.ch.close()


def _number(value: object) -> object:
    """Decimals as strings (exact), floats rounded for display, tuples as lists."""
    if isinstance(value, Decimal):
        return api.decimal_string(value.quantize(Decimal("0.0001")))
    if isinstance(value, float):
        return round(value, 6)
    if isinstance(value, tuple):
        return [_number(item) for item in value]
    if isinstance(value, dict):
        return {key: _number(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_number(item) for item in value]
    return value


def _range(market: Market, interval: str, start: datetime, end: datetime) -> tuple[int, int, int]:
    if interval not in api.INTERVALS:
        raise HTTPException(status_code=422, detail=f"Unsupported interval: {interval}")
    seconds = api.INTERVALS[interval]
    first_epoch = int(api.as_utc(start, "start").timestamp()) // seconds * seconds
    end_epoch = int(api.as_utc(end, "end").timestamp()) // seconds * seconds
    if end_epoch <= first_epoch:
        raise HTTPException(status_code=422, detail="end must be at least one bar after start")
    if (end_epoch - first_epoch) // seconds > MAX_RESEARCH_BARS:
        raise HTTPException(status_code=422, detail=f"range exceeds {MAX_RESEARCH_BARS} bars; use a larger interval or a shorter range")
    # Only completed bars: research never uses a bar that is still forming.
    now_epoch = int(datetime.now(timezone.utc).timestamp()) // seconds * seconds
    return seconds, first_epoch, min(end_epoch, now_epoch)


async def _load(market: Market, interval: str, aggregation: str, start: datetime, end: datetime):
    seconds, first_epoch, end_epoch = _range(market, interval, start, end)
    units = aggregation_to_units(api.parse_aggregation(aggregation, market.exchange))
    parameters = SignalParameters()
    bars = await api.load_signal_bars(
        exchange=market.exchange, symbol=market.symbol, seconds=seconds, first_epoch=first_epoch, end_epoch=end_epoch,
        aggregation_units=units, parameters=parameters,
    )
    range_start = datetime.fromtimestamp(first_epoch, timezone.utc)
    range_end = datetime.fromtimestamp(end_epoch, timezone.utc)
    signals = [signal for signal in detect_signals(bars, parameters) if range_start <= signal.time < range_end]
    gaps = await asyncio.to_thread(api.query_data_gaps, market=market, start=bars[0].start if bars else range_start, end=range_end)
    in_range = [bar for bar in bars if bar.start >= range_start]
    coverage = {
        "start": range_start.isoformat(),
        "end": range_end.isoformat(),
        "bars": len(in_range),
        "traded_bars": sum(1 for bar in in_range if bar.traded),
        "data_gaps": len(gaps),
        "data_gap_seconds": round(sum((gap_end - gap_start).total_seconds() for gap_start, gap_end in gaps), 1),
        "gap_detection": "exact trade-ID gaps" if market.trade_ids else "order book silences >= 10 s (the feed has no trade IDs)",
    }
    return bars, signals, gaps, range_end, coverage


@router.get("/api/v1/research/signal-stats")
async def signal_stats(
    exchange: str = Query(default=DEFAULT_EXCHANGE),
    interval: str = Query(default="5m"),
    aggregation: str = Query(default="1"),
    start: datetime = Query(...),
    end: datetime = Query(...),
    horizons: str = Query(default="1,3,5,10,20"),
) -> dict[str, object]:
    """How price moved after each signal kind, at several bar horizons, versus all bars."""
    market = api.resolve_market(exchange)
    try:
        selected = tuple(sorted({int(item) for item in horizons.split(",") if item.strip()}))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="horizons must be comma-separated integers") from exc
    if not selected or selected[0] < 1 or selected[-1] > 100 or len(selected) > 8:
        raise HTTPException(status_code=422, detail="1 to 8 horizons, each between 1 and 100 bars")
    bars, signals, gaps, range_end, coverage = await _load(market, interval, aggregation, start, end)
    outcomes = await asyncio.to_thread(signal_outcomes, bars, signals, selected, data_end=range_end, gaps=gaps)
    return {
        "exchange": market.exchange,
        "symbol": market.symbol,
        "interval": interval,
        "display_aggregation": aggregation,
        "coverage": coverage,
        "horizons": list(selected),
        "method": (
            "Entry = open of the bar after the signal bar (its first trade). Move at horizon h = close h bars later "
            "minus entry, signed so positive means price moved the signal's way. Hit rate = share of positive moves "
            "(95% Wilson interval). Baseline = the same measurement from every bar. Signals whose window overlaps a "
            "data gap, or runs past the data, are left out. Prices in $ per BTC; no fees."
        ),
        "disclaimer": DISCLAIMER,
        **_number(outcomes),
    }


class BacktestRequest(BaseModel):
    exchange: str = DEFAULT_EXCHANGE
    interval: str = "5m"
    aggregation: str = "1"
    start: datetime
    end: datetime
    kinds: list[Literal["absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"]] = Field(
        default_factory=lambda: list(SIGNAL_KINDS), min_length=1
    )
    sides: list[Literal["long", "short"]] = Field(default_factory=lambda: ["long", "short"], min_length=1)
    mtf_filter: Literal["any", "with", "not_against"] = "any"
    stop_mode: Literal["fixed", "signal"] = "signal"
    stop_distance: Decimal = Field(default=Decimal("10"), ge=0, le=100_000)
    target_r: Decimal = Field(default=Decimal("2"), ge=0, le=100)
    target_fill: Literal["through", "touch"] = "through"
    max_hold_bars: int = Field(default=10, ge=1, le=500)
    fee_bps: Decimal = Field(default=Decimal("5"), ge=0, le=100)
    slippage_ticks: int = Field(default=0, ge=0, le=100)


def _trade_row(trade: BacktestTrade) -> dict[str, object]:
    return {
        "signal_kind": trade.signal.kind,
        "signal_time": trade.signal.time.isoformat(),
        "signal_price": api.units_string(trade.signal.price_units),
        "mtf": (trade.signal.mtf or {}).get("flow_agreement", "unknown"),
        "side": trade.side,
        "entry_time": trade.entry_time.isoformat(),
        "entry_price": _number(trade.entry_price),
        "stop": _number(trade.stop),
        "target": _number(trade.target) if trade.target is not None else None,
        "exit_time": trade.exit_time.isoformat(),
        "exit_price": _number(trade.exit_price),
        "exit_reason": trade.exit_reason,
        "risk": _number(trade.risk),
        "gross": _number(trade.gross),
        "fees": _number(trade.fees),
        "net": _number(trade.net),
        "r": _number(trade.r),
        "mfe": _number(trade.mfe),
        "mae": _number(trade.mae),
        "bars_held": trade.bars_held,
    }


@router.post("/api/v1/research/backtest")
async def backtest(request: BacktestRequest) -> dict[str, object]:
    """Simulate the strategy rules on stored trades: one position at a time, $ per 1 BTC."""
    market = api.resolve_market(request.exchange)
    rules = StrategyRules(
        kinds=frozenset(request.kinds), sides=frozenset(request.sides), mtf_filter=request.mtf_filter,
        stop_mode=request.stop_mode, stop_distance=request.stop_distance, target_r=request.target_r,
        target_fill=request.target_fill, max_hold_bars=request.max_hold_bars, fee_bps=request.fee_bps,
        slippage_ticks=request.slippage_ticks,
    )
    if rules.stop_mode == "fixed" and rules.stop_distance <= 0:
        raise HTTPException(status_code=422, detail="a fixed stop needs stop_distance > 0")
    bars, signals, gaps, range_end, coverage = await _load(market, request.interval, request.aggregation, request.start, request.end)

    def simulate():
        prices = ClickHousePriceSource(market)
        try:
            return run_backtest(bars, signals, rules, prices, tick=market.price_tick, data_end=range_end, gaps=gaps), prices.queries
        finally:
            prices.close()

    result, queries = await asyncio.to_thread(simulate)
    equity = Decimal(0)
    equity_r = Decimal(0)
    curve = []
    for trade in result.trades:
        equity += trade.net
        equity_r += trade.r
        curve.append({"time": trade.exit_time.isoformat(), "net": _number(equity), "r": _number(equity_r)})
    return {
        "exchange": market.exchange,
        "symbol": market.symbol,
        "interval": request.interval,
        "display_aggregation": request.aggregation,
        "rules": _number(request.model_dump(mode="python", exclude={"start", "end"})),
        "coverage": coverage,
        "signals_in_range": len(signals),
        "signals_considered": result.considered,
        "skipped": result.skipped,
        "summary": _number(summarize(result.trades)),
        "breakdown": _number(breakdown(result.trades)),
        "equity_curve": curve,
        "trades": [_trade_row(trade) for trade in result.trades[-MAX_TRADES_RETURNED:]],
        "trades_truncated": len(result.trades) > MAX_TRADES_RETURNED,
        "price_queries": queries,
        "assumptions": [
            "Signals are the Phase 4 detectors on closed bars; a position opens at the first trade at or after the signal bar closes.",
            "One position at a time; signals while a position is open are skipped.",
            "Entries and stop/time exits are market orders filled at the worst price printed in that millisecond, plus the slippage setting.",
            "Targets are limit orders: they fill at the target price only when a trade prints beyond it (or at it, with 'touch').",
            "If the stop and the target are reached in the same millisecond, the stop is assumed.",
            "Fees are charged on both sides at the fee setting (bps of notional); funding is not included.",
            "Trades whose holding window overlaps a data gap are left out.",
            "P&L is per 1 BTC of position, before any account sizing.",
        ],
        "disclaimer": DISCLAIMER,
    }
