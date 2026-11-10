from decimal import Decimal

import pytest

from app import signal_tuning
from app.signal_tuning import TUNABLES, TuningError, describe, normalize, parameters_for, parse_tuning
from app.signals import SignalParameters, detect_absorption
from tests.test_signals import bar, history


def test_every_default_is_a_valid_setting_and_described() -> None:
    for tunable in TUNABLES:
        default = Decimal(tunable.default)
        assert tunable.low <= default <= tunable.high and default % tunable.step == 0, tunable.name
    described = {item["name"]: item for item in describe()}
    assert described["absorption_volume_ratio"] == {
        "name": "absorption_volume_ratio", "group": "absorption", "label": "Absorbed volume", "help": described["absorption_volume_ratio"]["help"],
        "integer": False, "min": "1.5", "max": "6", "step": "0.1", "default": "2.5",
    }
    assert described["cooldown_bars"]["integer"] is True


def test_a_tuning_is_canonical_sorted_without_defaults() -> None:
    assert normalize("") == "" and normalize("  ") == ""
    assert normalize(" cooldown_bars = 2 , absorption_volume_ratio=3.00") == "absorption_volume_ratio=3,cooldown_bars=2"
    assert normalize("absorption_volume_ratio=2.5,cooldown_bars=3") == ""  # both are the defaults
    assert parse_tuning("absorption_dominance=0.75") == {"absorption_dominance": Decimal("0.75")}


@pytest.mark.parametrize("bad", [
    "nope=1", "absorption_volume_ratio", "absorption_volume_ratio=x", "absorption_volume_ratio=NaN", "absorption_volume_ratio=9",
    "absorption_volume_ratio=2.55", "cooldown_bars=1.5", "cooldown_bars=2,cooldown_bars=4", "a=1," * 200,
])
def test_invalid_tunings_are_refused(bad: str) -> None:
    with pytest.raises(TuningError):
        parse_tuning(bad)


def test_parameters_take_the_tuned_values_with_the_right_types() -> None:
    parameters = parameters_for("absorption_volume_ratio=3,trapped_confirm_bars=5")
    assert parameters.absorption_volume_ratio == Decimal("3") and isinstance(parameters.absorption_volume_ratio, Decimal)
    assert parameters.trapped_confirm_bars == 5 and isinstance(parameters.trapped_confirm_bars, int)
    assert parameters.lookback_bars == SignalParameters().lookback_bars  # not tunable
    assert parameters_for("") == SignalParameters() == signal_tuning.DEFAULTS


def test_a_tuned_threshold_changes_what_is_detected() -> None:
    # 30 BTC sold into the low row against a mean row of 8: a volume ratio of 3.75.
    bars = history() + [bar(6, [(100, "30", "2"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=102, close=104)]
    bullish = lambda parameters: [s for s in detect_absorption(bars, 6, parameters) if s.direction == "bullish"]  # noqa: E731
    assert len(bullish(parameters_for(""))) == 1
    assert len(bullish(parameters_for("absorption_volume_ratio=3.5"))) == 1
    assert bullish(parameters_for("absorption_volume_ratio=4.5")) == []
    # Sellers are 30 of 40 BTC in the low row (0.75): enough for the default 0.6, not for 0.8.
    mixed = history() + [bar(6, [(100, "30", "10"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=102, close=104)]
    assert [s for s in detect_absorption(mixed, 6, parameters_for("")) if s.direction == "bullish"]
    assert [s for s in detect_absorption(mixed, 6, parameters_for("absorption_dominance=0.8")) if s.direction == "bullish"] == []
