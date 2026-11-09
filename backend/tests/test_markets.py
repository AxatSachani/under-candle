from dataclasses import replace
from datetime import datetime, timezone
from decimal import Decimal

import pytest

from app import markets
from app.alerts import RULE_ADAPTER, AlertEngine, StoredRule, base_asset
from app.models import Trade


def test_market_list_parses_symbols_and_ticks_and_rejects_bad_entries() -> None:
    assert markets.parse_symbols("btcusdt:0.1, ETHUSDT:0.01") == [("BTCUSDT", Decimal("0.1")), ("ETHUSDT", Decimal("0.01"))]
    for bad in ("", "BTCUSDT", "BTCUSDT:abc", "BTCUSDT:0", "BTC-USDT:0.1", "BTCUSDT:0.1,BTCUSDT:0.1"):
        with pytest.raises(ValueError):
            markets.parse_symbols(bad)


def test_several_symbols_on_one_exchange_are_separate_markets(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(markets.settings, "binance_symbols", "BTCUSDT:0.1,ETHUSDT:0.01")
    registry = markets._markets()
    assert list(registry) == [("BINANCE_USDM", "BTCUSDT"), ("BINANCE_USDM", "ETHUSDT")]
    assert registry[("BINANCE_USDM", "ETHUSDT")].price_tick == Decimal("0.01")
    assert registry[("BINANCE_USDM", "ETHUSDT")].id == "BINANCE_USDM:ETHUSDT"
    # Unset keeps the single-market settings.
    monkeypatch.setattr(markets.settings, "binance_symbols", "")
    assert list(markets._markets()) == [("BINANCE_USDM", markets.settings.symbol)]


def eth_trade(price: str, symbol: str) -> Trade:
    now = datetime.now(timezone.utc)
    return Trade(
        event_time=now, received_at=now, exchange="BINANCE_USDM", symbol=symbol, price=Decimal(price), quantity=Decimal("1"),
        quote_quantity=Decimal(price), aggressor_side="BUY", buyer_is_maker=False, raw_payload="{}",
    )


def test_alert_rules_watch_only_their_own_symbol(monkeypatch: pytest.MonkeyPatch) -> None:
    eth = replace(markets.DEFAULT_MARKET, symbol="ETHUSDT", price_tick=Decimal("0.01"))
    monkeypatch.setitem(markets.MARKETS, eth.key, eth)
    engine = AlertEngine(storage=None, feeds={}, pg=None, evaluate=True)
    engine.rules["btc"] = StoredRule("btc", "user-1", 1, RULE_ADAPTER.validate_python({"type": "price", "price": "3000", "cooldown_seconds": 0}))
    engine.rules["eth"] = StoredRule("eth", "user-1", 1, RULE_ADAPTER.validate_python({"type": "price", "price": "3000", "symbol": "ethusdt", "cooldown_seconds": 0}))
    # ETH crossing 3000 must not look like BTC "falling" from 76,000 to 3,000.
    for price, symbol in (("76000", "BTCUSDT"), ("2999", "ETHUSDT"), ("3001", "ETHUSDT"), ("76010", "BTCUSDT")):
        engine.on_trade(eth_trade(price, symbol))
    fired = []
    while not engine.queue.empty():
        fired.append(engine.queue.get_nowait())
    assert [item.rule.id for item in fired] == ["eth"]
    assert fired[0].message.startswith("ETHUSDT traded up through 3000")
    with pytest.raises(Exception):
        RULE_ADAPTER.validate_python({"type": "price", "price": "1", "symbol": "DOGEUSDT"})
    assert (base_asset("BTCUSDT"), base_asset("ETHUSDC"), base_asset("XYZ")) == ("BTC", "ETH", "XYZ")
