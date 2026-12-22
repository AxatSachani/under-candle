import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from pydantic import ValidationError

import app.alerts as alerts
from app.alerts import RULE_ADAPTER, AlertEngine, StoredRule, price_crossed
from app.models import Trade

D = Decimal


def trade(price: str, quantity: str = "0.1", side: str = "BUY", *, at: datetime | None = None, exchange: str = "BINANCE_USDM") -> Trade:
    time = at or datetime.now(timezone.utc)
    return Trade(
        event_time=time, received_at=time, exchange=exchange, symbol="BTCUSDT", price=D(price), quantity=D(quantity),
        quote_quantity=D(price) * D(quantity), aggressor_side=side, buyer_is_maker=side == "SELL", raw_payload="{}",
    )


def engine_with(*definitions: dict) -> AlertEngine:
    engine = AlertEngine(storage=None, feeds={}, pg=None, evaluate=True)
    for index, definition in enumerate(definitions):
        engine.rules[str(index)] = StoredRule(str(index), "user-1", 1, RULE_ADAPTER.validate_python(definition))
    return engine


def drained(engine: AlertEngine) -> list:
    items = []
    while not engine.queue.empty():
        items.append(engine.queue.get_nowait())
    return items


def test_price_crossing_directions() -> None:
    assert price_crossed("above", D(100), D("99.9"), D(100))
    assert not price_crossed("above", D(100), D(100), D("100.1")), "already at the level: no new cross"
    assert price_crossed("below", D(100), D("100.1"), D(100))
    assert not price_crossed("below", D(100), D("99.9"), D(101))
    assert price_crossed("cross", D(100), D(101), D(99)) and price_crossed("cross", D(100), D(99), D(101))


def test_price_rule_fires_once_per_cooldown_and_only_on_live_trades() -> None:
    engine = engine_with({"type": "price", "price": "100", "direction": "cross", "cooldown_seconds": 3600})
    engine.on_trade(trade("99"))
    engine.on_trade(trade("100.5"))
    engine.on_trade(trade("99.5"))  # crosses again, inside the cooldown
    [fired] = drained(engine)
    assert "up through 100" in fired.message
    old = datetime.now(timezone.utc) - timedelta(minutes=5)
    history = engine_with({"type": "price", "price": "100"})
    history.on_trade(trade("99", at=old))
    history.on_trade(trade("101", at=old))
    assert drained(history) == [] and history.skipped_history == 2, "backfilled trades are history, not alerts"


def test_large_order_sums_fills_of_one_millisecond_and_side() -> None:
    engine = engine_with({"type": "large_order", "min_quantity": "1", "side": "SELL", "cooldown_seconds": 0})
    now = datetime.now(timezone.utc)
    engine.on_trade(trade("100", "0.6", "SELL", at=now))
    engine.on_trade(trade("99.9", "0.6", "SELL", at=now))  # same order: 1.2 BTC -> fires once
    engine.on_trade(trade("99.8", "0.6", "SELL", at=now))  # still the same order: no second alert
    engine.on_trade(trade("99.8", "5", "BUY", at=now))  # buy side not watched
    [fired] = drained(engine)
    assert fired.details["quantity"] == "1.2" and fired.details["vwap"] == "99.95"


def test_once_rules_never_fire_twice() -> None:
    engine = engine_with({"type": "price", "price": "100", "repeat": "once", "cooldown_seconds": 0})
    for price in ("99", "101", "99", "101"):
        engine.on_trade(trade(price))
    assert len(drained(engine)) == 1


def test_bar_delta_rule_checks_each_closed_bar_once_and_never_the_past(monkeypatch) -> None:
    engine = engine_with({"type": "bar_delta", "interval": "1m", "threshold": "5", "side": "negative", "cooldown_seconds": 0})
    calls = []
    monkeypatch.setattr(alerts.api, "query_delta", lambda **kwargs: calls.append(kwargs["start"]) or D("-7.5"))
    start = datetime(2026, 1, 1, 0, 10, 4, tzinfo=timezone.utc)
    asyncio.run(engine._check_bars(start))  # first look: records the position only
    asyncio.run(engine._check_bars(start + timedelta(seconds=30)))  # same bar
    asyncio.run(engine._check_bars(start + timedelta(seconds=60)))  # the 00:10 bar has closed
    assert calls == [datetime(2026, 1, 1, 0, 10, tzinfo=timezone.utc)]
    [fired] = drained(engine)
    assert "delta -7.5 BTC" in fired.message


def test_feed_rule_fires_once_per_outage() -> None:
    engine = engine_with({"type": "feed", "stale_seconds": 30, "cooldown_seconds": 0})
    now = datetime.now(timezone.utc)

    class Feed:
        last_message_at = now - timedelta(seconds=40)

    engine.feeds = {("BINANCE_USDM", "BTCUSDT"): Feed()}
    engine._check_feeds(now)
    engine._check_feeds(now + timedelta(seconds=5))
    Feed.last_message_at = now + timedelta(seconds=6)
    engine._check_feeds(now + timedelta(seconds=7))  # recovered
    Feed.last_message_at = now
    engine._check_feeds(now + timedelta(seconds=60))  # second outage
    assert len(drained(engine)) == 2


def test_rule_validation() -> None:
    with pytest.raises(ValidationError):
        RULE_ADAPTER.validate_python({"type": "price", "price": "-1"})
    with pytest.raises(ValidationError):
        RULE_ADAPTER.validate_python({"type": "price", "price": "1", "exchange": "NOPE"})
    with pytest.raises(ValidationError):
        RULE_ADAPTER.validate_python({"type": "signal", "kinds": []})
    rule = RULE_ADAPTER.validate_python({"type": "signal", "kinds": ["absorption"], "interval": "1m"})
    assert rule.directions == ["bullish", "bearish"]


def test_signal_rules_store_a_canonical_tuning_and_refuse_a_bad_one() -> None:
    rule = RULE_ADAPTER.validate_python({"type": "signal", "tuning": "cooldown_bars=2, absorption_volume_ratio=3.0"})
    assert rule.tuning == "absorption_volume_ratio=3,cooldown_bars=2"
    assert RULE_ADAPTER.validate_python({"type": "signal"}).tuning == ""
    with pytest.raises(ValidationError):
        RULE_ADAPTER.validate_python({"type": "signal", "tuning": "absorption_volume_ratio=99"})


def test_signal_rules_are_evaluated_under_their_own_tuning(monkeypatch) -> None:
    from app.signals import Signal

    engine = engine_with(
        {"type": "signal", "interval": "1m", "kinds": ["absorption"], "cooldown_seconds": 0},
        {"type": "signal", "interval": "1m", "kinds": ["absorption"], "cooldown_seconds": 0, "tuning": "absorption_volume_ratio=4"},
    )
    bar_start = datetime(2026, 1, 1, 0, 10, tzinfo=timezone.utc)
    seen = []

    async def bars(**kwargs):
        return kwargs["parameters"]

    def detect(parameters_as_bars, parameters):
        # Only the default rules find an absorption on this bar.
        seen.append(parameters.absorption_volume_ratio)
        if parameters.absorption_volume_ratio != D("2.5"):
            return []
        return [Signal("absorption", "bullish", bar_start, 100, None, None, False, "Bullish absorption", {})]

    monkeypatch.setattr(alerts.api, "load_signal_bars", bars)
    monkeypatch.setattr(alerts, "detect_signals", detect)
    start = datetime(2026, 1, 1, 0, 10, 4, tzinfo=timezone.utc)
    asyncio.run(engine._check_bars(start))  # first look per tuning: records the position only
    asyncio.run(engine._check_bars(start + timedelta(seconds=60)))
    assert sorted(seen) == [D("2.5"), D("4")]
    [fired] = drained(engine)
    assert fired.rule.id == "0" and fired.details["signal_kind"] == "absorption"


class FakePool:
    """Stands in for asyncpg: alert_rules rows, filtered by user like the real query."""

    def __init__(self, rows: list[dict]):
        self.rows = rows

    async def fetch(self, query: str, *args):
        if "WHERE user_id" in query:
            return sorted((row for row in self.rows if row["user_id"] == args[0]), key=lambda row: row["id"])
        return list(self.rows)


def test_rule_list_reads_the_database_not_a_stale_process_copy() -> None:
    price = {"type": "price", "price": "100000", "direction": "above", "repeat": "once"}
    pool = FakePool([
        {"id": "b", "user_id": "user-1", "version": 1, "definition": price},
        {"id": "c", "user_id": "user-2", "version": 1, "definition": price},
        {"id": "d", "user_id": "user-1", "version": 1, "definition": {"type": "nonsense"}},
    ])
    # An API process: it loaded the rules at start and never evaluates, so it never refreshes.
    engine = AlertEngine(storage=None, feeds={}, pg=pool, evaluate=False)
    asyncio.run(engine.refresh())
    # Afterwards the evaluator switches the "once" rule off, and another API copy adds a rule.
    pool.rows[0] = {**pool.rows[0], "version": 2, "definition": {**price, "enabled": False}}
    pool.rows.append({"id": "a", "user_id": "user-1", "version": 1, "definition": price})

    rules = asyncio.run(engine.rules_of("user-1"))
    assert [rule.id for rule in rules] == ["a", "b"]  # only this user's readable rules, in id order
    assert rules[1].version == 2 and rules[1].definition.enabled is False
    assert engine.rules["b"].definition.enabled is True  # the process copy is what was stale
