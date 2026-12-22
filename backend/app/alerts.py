"""Alerts (Phase 5): rules evaluated live by the ingesting backend, delivered in the app.

Rule types:
- price: a trade crosses a level (above, below, or either way).
- large_order: an aggressive order (fills sharing a millisecond and side, summed) reaches a size.
- signal: a Phase 4 signal on a bar that just closed (never a provisional one).
- bar_delta: a bar closes with |delta| at or above a threshold.
- feed: no market data from an exchange for a number of seconds.

Rules and fired alerts belong to a user and are stored in Postgres; a fired alert is also
published on the user's Redis channel `alerts:<user id>`, which that user's /ws/market
connections forward to the browser. Only trades that are
live (not re-fetched history) are evaluated, and nothing is evaluated retroactively after
a restart. Alerts describe market data; they are not trade instructions.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Annotated, Any, Literal, Union

import orjson
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, TypeAdapter, field_validator, model_validator

from . import api
from .auth import User, require_user
from .config import settings
from .footprint import aggregation_to_units
from .markets import DEFAULT_EXCHANGE, DEFAULT_SYMBOL, MARKETS, market_for
from .models import Trade
from . import signal_tuning
from .signals import detect_signals

logger = logging.getLogger("orderflow.alerts")

# A trade older than this when it reaches the engine is history (e.g. a backfill), not news.
LIVE_TRADE_SECONDS = 30
# Wait this long after a bar ends before reading it, so its last trades are stored.
BAR_SETTLE_SECONDS = 3
RULE_REFRESH_SECONDS = 10
SIGNAL_KINDS = Literal["absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"]


def user_channel(user_id: str) -> str:
    return f"alerts:{user_id}"


class RuleBase(BaseModel):
    name: str = Field(default="", max_length=120)
    enabled: bool = True
    exchange: str = DEFAULT_EXCHANGE
    # Rules saved before markets had several symbols have none: they are for the default market.
    symbol: str = DEFAULT_SYMBOL
    # "once" disables the rule after it fires; "every" re-arms after the cooldown.
    repeat: Literal["once", "every"] = "every"
    cooldown_seconds: int = Field(default=60, ge=0, le=86_400)

    @model_validator(mode="after")
    def known_market(self):
        self.symbol = self.symbol.upper()
        if market_for(self.exchange, self.symbol) is None:
            raise ValueError(f"unknown market; one of {[market.id for market in MARKETS.values()]}")
        return self


class PriceRule(RuleBase):
    type: Literal["price"] = "price"
    price: Decimal = Field(gt=0)
    direction: Literal["above", "below", "cross"] = "cross"


class LargeOrderRule(RuleBase):
    type: Literal["large_order"] = "large_order"
    min_quantity: Decimal = Field(gt=0)
    side: Literal["any", "BUY", "SELL"] = "any"


class SignalRule(RuleBase):
    type: Literal["signal"] = "signal"
    interval: Literal["1m", "3m", "5m", "15m", "30m", "1h"] = "5m"
    aggregation: str = "1"
    kinds: list[SIGNAL_KINDS] = Field(default_factory=lambda: ["absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"], min_length=1)
    directions: list[Literal["bullish", "bearish"]] = Field(default_factory=lambda: ["bullish", "bearish"], min_length=1)
    mtf_filter: Literal["any", "with", "not_against"] = "any"
    # The signal thresholds it fires on (app/signal_tuning.py), canonical; "" = the defaults.
    tuning: str = Field(default="", max_length=400)

    @field_validator("tuning")
    @classmethod
    def _canonical_tuning(cls, value: str) -> str:
        try:
            return signal_tuning.normalize(value)
        except signal_tuning.TuningError as exc:
            raise ValueError(str(exc)) from exc


class BarDeltaRule(RuleBase):
    type: Literal["bar_delta"] = "bar_delta"
    interval: Literal["1m", "3m", "5m", "15m", "30m", "1h"] = "5m"
    threshold: Decimal = Field(gt=0)
    side: Literal["any", "positive", "negative"] = "any"


class FeedRule(RuleBase):
    type: Literal["feed"] = "feed"
    stale_seconds: int = Field(default=30, ge=5, le=3600)


RuleDefinition = Annotated[Union[PriceRule, LargeOrderRule, SignalRule, BarDeltaRule, FeedRule], Field(discriminator="type")]
RULE_ADAPTER: TypeAdapter = TypeAdapter(RuleDefinition)


@dataclass
class StoredRule:
    id: str
    user_id: str
    version: int
    definition: Any  # one of the rule models


@dataclass(frozen=True)
class Fired:
    rule: StoredRule
    event_time: datetime
    message: str
    details: dict


def price_crossed(direction: str, level: Decimal, previous: Decimal, price: Decimal) -> bool:
    """A move from `previous` to `price` reaches `level` from below (above) or above (below)."""
    up = previous < level <= price
    down = previous > level >= price
    return up if direction == "above" else down if direction == "below" else up or down


def _fmt(value: Decimal) -> str:
    return format(value.normalize(), "f")


def base_asset(symbol: str) -> str:
    """BTCUSDT -> BTC: the unit quantities are counted in."""
    for quote in ("USDT", "USDC", "BUSD", "USD"):
        if symbol.endswith(quote) and len(symbol) > len(quote):
            return symbol[: -len(quote)]
    return symbol


class AlertEngine:
    def __init__(self, storage: Any, feeds: dict[str, Any], pg: Any, *, evaluate: bool):
        self.storage = storage
        self.pg = pg
        self.feeds = feeds
        self.evaluate = evaluate
        self.rules: dict[str, StoredRule] = {}
        self.last_fired: dict[str, datetime] = {}
        self.last_price: dict[str, Decimal] = {}
        # exchange -> (event time, side, summed quantity, notional) of the order being printed.
        self.order: dict[str, tuple[datetime, str, Decimal, Decimal]] = {}
        self.bars_done: dict[tuple, datetime] = {}
        self.feed_down: set[str] = set()
        self.queue: asyncio.Queue[Fired] = asyncio.Queue(maxsize=10_000)
        self.tasks: list[asyncio.Task] = []
        self.fired = 0
        self.dropped = 0
        self.skipped_history = 0
        self.errors = 0
        self.last_error: str | None = None

    # -- rules ------------------------------------------------------------------------

    @staticmethod
    def _stored(rows) -> list[StoredRule]:
        rules = []
        for row in rows:
            try:
                rules.append(StoredRule(row["id"], row["user_id"], row["version"], RULE_ADAPTER.validate_python(row["definition"])))
            except Exception:
                logger.exception("Ignoring unreadable alert rule %s", row["id"])
        return rules

    async def refresh(self) -> None:
        rows = await self.pg.fetch("SELECT id::text, user_id::text, version, definition FROM alert_rules")
        self.rules = {rule.id: rule for rule in self._stored(rows)}

    async def rules_of(self, user_id: str) -> list[StoredRule]:
        """A user's rules as stored now. Read from Postgres, not from `self.rules`: only the
        evaluating process refreshes that copy, so an API process would miss rules saved through
        another API copy, and a "once" rule the evaluator has since switched off."""
        rows = await self.pg.fetch(
            "SELECT id::text, user_id::text, version, definition FROM alert_rules WHERE user_id = $1 ORDER BY id", user_id,
        )
        return self._stored(rows)

    async def save(self, user_id: str, rule_id: str | None, definition: Any) -> StoredRule:
        document = definition.model_dump(mode="json")
        if rule_id is None:
            count = await self.pg.fetchval("SELECT count(*) FROM alert_rules WHERE user_id = $1", user_id)
            if count >= settings.max_alert_rules_per_user:
                raise OverflowError(f"at most {settings.max_alert_rules_per_user} alert rules per user")
            row = await self.pg.fetchrow(
                "INSERT INTO alert_rules (user_id, definition) VALUES ($1, $2) RETURNING id::text, version", user_id, document,
            )
        else:
            row = await self.pg.fetchrow(
                """UPDATE alert_rules SET definition = $3, version = version + 1, updated_at = now()
                   WHERE id = $1 AND user_id = $2 RETURNING id::text, version""",
                rule_id, user_id, document,
            )
            if row is None:
                raise KeyError(rule_id)
        stored = StoredRule(row["id"], user_id, row["version"], definition)
        self.rules[stored.id] = stored
        self.last_fired.pop(stored.id, None)
        return stored

    async def delete(self, user_id: str, rule_id: str) -> None:
        deleted = await self.pg.fetchval("DELETE FROM alert_rules WHERE id = $1 AND user_id = $2 RETURNING id::text", rule_id, user_id)
        if deleted is None:
            raise KeyError(rule_id)
        self.rules.pop(rule_id, None)

    def _active(self, kind: str, market: tuple[str, str] | None = None) -> list[StoredRule]:
        return [
            rule for rule in self.rules.values()
            if rule.definition.enabled and rule.definition.type == kind
            and (market is None or (rule.definition.exchange, rule.definition.symbol) == market)
        ]

    def _ready(self, rule: StoredRule, now: datetime) -> bool:
        last = self.last_fired.get(rule.id)
        if last is None:
            return True
        # A "once" rule is disabled when its alert is stored; never fire it twice meanwhile.
        return rule.definition.repeat != "once" and (now - last).total_seconds() >= rule.definition.cooldown_seconds

    def _fire(self, rule: StoredRule, event_time: datetime, message: str, details: dict) -> None:
        now = datetime.now(timezone.utc)
        if not self._ready(rule, now):
            return
        self.last_fired[rule.id] = now
        try:
            self.queue.put_nowait(Fired(rule, event_time, message, details))
        except asyncio.QueueFull:
            self.dropped += 1

    # -- live trades ------------------------------------------------------------------

    def on_trade(self, trade: Trade) -> None:
        """Storage listener: price and large-order rules, on live trades only."""
        now = datetime.now(timezone.utc)
        if (now - trade.event_time).total_seconds() > LIVE_TRADE_SECONDS:
            self.skipped_history += 1
            return
        market = (trade.exchange, trade.symbol)
        previous = self.last_price.get(market)
        self.last_price[market] = trade.price
        if previous is not None:
            for rule in self._active("price", market):
                definition = rule.definition
                if price_crossed(definition.direction, definition.price, previous, trade.price):
                    moved = "up through" if trade.price >= definition.price else "down through"
                    self._fire(rule, trade.event_time, f"{trade.symbol} traded {moved} {_fmt(definition.price)} (last {_fmt(trade.price)})",
                               {"price": str(trade.price), "level": str(definition.price)})

        order = self.order.get(market)
        if order and order[0] == trade.event_time and order[1] == trade.aggressor_side:
            before = order[2]
            order = (order[0], order[1], order[2] + trade.quantity, order[3] + trade.price * trade.quantity)
        else:
            before = Decimal(0)
            order = (trade.event_time, trade.aggressor_side, trade.quantity, trade.price * trade.quantity)
        self.order[market] = order
        for rule in self._active("large_order", market):
            definition = rule.definition
            if definition.side not in ("any", order[1]):
                continue
            if before < definition.min_quantity <= order[2]:
                vwap = (order[3] / order[2]).quantize(Decimal("0.01"))
                self._fire(rule, order[0], f"{trade.symbol} aggressive {'buy' if order[1] == 'BUY' else 'sell'} of {_fmt(order[2])} {base_asset(trade.symbol)} at ~{_fmt(vwap)}",
                           {"side": order[1], "quantity": str(order[2]), "vwap": str(vwap)})

    # -- closed bars ------------------------------------------------------------------

    async def _check_bars(self, now: datetime) -> None:
        groups: dict[tuple, list[StoredRule]] = {}
        for rule in self._active("signal") + self._active("bar_delta"):
            definition = rule.definition
            # Signal rules with different thresholds see different signals: one group per tuning.
            key = (definition.type, definition.exchange, definition.symbol, definition.interval, getattr(definition, "aggregation", ""), getattr(definition, "tuning", ""))
            groups.setdefault(key, []).append(rule)
        for key, rules in groups.items():
            kind, exchange, symbol, interval, aggregation, tuning = key
            seconds = api.INTERVALS[interval]
            settled = int((now - timedelta(seconds=BAR_SETTLE_SECONDS)).timestamp()) // seconds * seconds
            bar_start = datetime.fromtimestamp(settled - seconds, timezone.utc)
            done = self.bars_done.get(key)
            self.bars_done[key] = bar_start
            # The first look at a group only records where to start: no alerts for the past.
            if done is None or bar_start <= done:
                continue
            market = MARKETS[(exchange, symbol)]
            if kind == "bar_delta":
                delta = await asyncio.to_thread(
                    api.query_delta, exchange=exchange, symbol=market.symbol, start=bar_start, end=bar_start + timedelta(seconds=seconds)
                )
                for rule in rules:
                    definition = rule.definition
                    if abs(delta) >= definition.threshold and (definition.side == "any" or (delta > 0) == (definition.side == "positive")):
                        self._fire(rule, bar_start, f"{market.symbol} {interval} bar closed with delta {'+' if delta > 0 else ''}{_fmt(delta)} {base_asset(market.symbol)}",
                                   {"interval": interval, "delta": str(delta), "bar_start": bar_start.isoformat()})
                continue
            parameters = signal_tuning.parameters_for(tuning)
            units = aggregation_to_units(Decimal(aggregation))
            bars = await api.load_signal_bars(
                exchange=exchange, symbol=market.symbol, seconds=seconds,
                first_epoch=int(bar_start.timestamp()), end_epoch=int(bar_start.timestamp()) + seconds,
                aggregation_units=units, parameters=parameters,
            )
            found = [signal for signal in await asyncio.to_thread(detect_signals, bars, parameters) if signal.time == bar_start and not signal.provisional]
            for signal in found:
                agreement = (signal.mtf or {}).get("flow_agreement", "unknown")
                for rule in rules:
                    definition = rule.definition
                    if signal.kind not in definition.kinds or signal.direction not in definition.directions:
                        continue
                    if (definition.mtf_filter == "with" and agreement != "with") or (definition.mtf_filter == "not_against" and agreement == "against"):
                        continue
                    self._fire(rule, signal.time, f"{market.symbol} {interval}: {signal.summary}", {
                        "interval": interval, "signal_kind": signal.kind, "direction": signal.direction,
                        "price": api.units_string(signal.price_units), "bar_start": signal.time.isoformat(), "mtf": agreement,
                    })

    def _check_feeds(self, now: datetime) -> None:
        for rule in self._active("feed"):
            market = MARKETS[(rule.definition.exchange, rule.definition.symbol)]
            feed = self.feeds.get(market.key)
            last = getattr(feed, "last_message_at", None)
            silent = last is None or (now - last).total_seconds() >= rule.definition.stale_seconds
            key = f"{rule.id}:{market.id}"
            if silent and key not in self.feed_down:
                self.feed_down.add(key)
                self._fire(rule, now, f"No {market.symbol} data from {market.label} for {rule.definition.stale_seconds}s or more",
                           {"last_message_at": last.isoformat() if last else None})
            elif not silent:
                self.feed_down.discard(key)

    # -- delivery ---------------------------------------------------------------------

    async def _deliver(self) -> None:
        while True:
            fired = await self.queue.get()
            fired_at = datetime.now(timezone.utc)
            event_id = uuid.uuid4().hex
            definition = fired.rule.definition
            try:
                event_id = await self.pg.fetchval(
                    """INSERT INTO alert_events (user_id, rule_id, rule_name, fired_at, event_time, exchange, symbol, kind, message, details)
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id::text""",
                    fired.rule.user_id, fired.rule.id, definition.name, fired_at, fired.event_time, definition.exchange,
                    definition.symbol, definition.type, fired.message, fired.details,
                )
                if definition.repeat == "once":
                    await self.save(fired.rule.user_id, fired.rule.id, definition.model_copy(update={"enabled": False}))
            except Exception as exc:
                self.errors += 1
                self.last_error = f"storing alert failed: {exc}"
                logger.exception("Could not store alert for rule %s", fired.rule.id)
            self.fired += 1
            payload = {
                "type": "alert", "id": event_id, "rule_id": fired.rule.id, "rule_name": definition.name,
                "kind": definition.type, "exchange": definition.exchange, "symbol": definition.symbol, "fired_at": fired_at.isoformat(),
                "event_time": fired.event_time.isoformat(), "message": fired.message, "details": fired.details,
            }
            await self.storage._publish(user_channel(fired.rule.user_id), orjson.dumps(payload).decode())

    async def _loop(self) -> None:
        refreshed = datetime.min.replace(tzinfo=timezone.utc)
        while True:
            now = datetime.now(timezone.utc)
            try:
                if (now - refreshed).total_seconds() >= RULE_REFRESH_SECONDS:
                    # Picks up rules edited through another API process.
                    await self.refresh()
                    refreshed = now
                await self._check_bars(now)
                self._check_feeds(now)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.errors += 1
                self.last_error = str(exc)
                logger.exception("Alert evaluation failed")
            await asyncio.sleep(1)

    async def start(self) -> None:
        try:
            await self.refresh()
        except Exception:
            logger.exception("Could not load alert rules")
        if self.evaluate:
            self.storage.trade_listeners.append(self.on_trade)
            self.tasks = [asyncio.create_task(self._loop()), asyncio.create_task(self._deliver())]

    async def stop(self) -> None:
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    def status(self) -> dict[str, object]:
        return {
            "evaluating": self.evaluate,
            "rules": len(self.rules),
            "enabled_rules": sum(1 for rule in self.rules.values() if rule.definition.enabled),
            "fired": self.fired,
            "dropped": self.dropped,
            "skipped_history_trades": self.skipped_history,
            "errors": self.errors,
            "last_error": self.last_error,
        }


# -- API ----------------------------------------------------------------------------------

router = APIRouter()


def _engine(request: Request) -> AlertEngine:
    engine = getattr(request.app.state, "alerts", None)
    if engine is None:
        raise HTTPException(status_code=503, detail="alert engine not running")
    return engine


def _rule_json(rule: StoredRule) -> dict[str, object]:
    return {"id": rule.id, "version": rule.version, **rule.definition.model_dump(mode="json")}


@router.get("/api/v1/alerts/rules")
async def list_rules(request: Request, user: User = Depends(require_user)) -> dict[str, object]:
    engine = _engine(request)
    return {"status": engine.status(), "rules": [_rule_json(rule) for rule in await engine.rules_of(user.id)]}


@router.post("/api/v1/alerts/rules", status_code=201)
async def create_rule(request: Request, definition: RuleDefinition, user: User = Depends(require_user)) -> dict[str, object]:
    _validate(definition)
    try:
        return _rule_json(await _engine(request).save(user.id, None, definition))
    except OverflowError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.put("/api/v1/alerts/rules/{rule_id}")
async def update_rule(request: Request, rule_id: uuid.UUID, definition: RuleDefinition, user: User = Depends(require_user)) -> dict[str, object]:
    _validate(definition)
    try:
        return _rule_json(await _engine(request).save(user.id, str(rule_id), definition))
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="no such rule") from exc


@router.delete("/api/v1/alerts/rules/{rule_id}", status_code=204)
async def delete_rule(request: Request, rule_id: uuid.UUID, user: User = Depends(require_user)) -> None:
    try:
        await _engine(request).delete(user.id, str(rule_id))
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="no such rule") from exc


def _validate(definition: Any) -> None:
    if definition.type == "signal":
        api.parse_aggregation(definition.aggregation, definition.exchange, definition.symbol)


@router.get("/api/v1/alerts/events")
async def list_events(request: Request, limit: int = Query(default=100, ge=1, le=1000), user: User = Depends(require_user)) -> dict[str, object]:
    rows = await request.app.state.pg.fetch(
        """SELECT id::text, rule_id::text, rule_name, fired_at, event_time, exchange, kind, message, details
           FROM alert_events WHERE user_id = $1 ORDER BY fired_at DESC LIMIT $2""",
        user.id, limit,
    )
    return {"events": [
        {"type": "alert", "id": row["id"], "rule_id": row["rule_id"], "rule_name": row["rule_name"],
         "fired_at": row["fired_at"].isoformat(), "event_time": row["event_time"].isoformat(), "exchange": row["exchange"],
         "kind": row["kind"], "message": row["message"], "details": row["details"]}
        for row in rows
    ]}
