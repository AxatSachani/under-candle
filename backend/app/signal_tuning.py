"""User tuning of the order-flow signal thresholds.

A tuning is a compact, canonical string of the thresholds that differ from the defaults, e.g.
"absorption_volume_ratio=3,cooldown_bars=2" (sorted by name, defaults left out; "" is the
defaults). The same string selects the rules everywhere a signal is computed: the chart
(/api/v1/signals), research (signal stats and backtests) and signal alerts (stored with the
rule), so all three always agree on what a signal is.

Only the thresholds below can be tuned, each within a range that keeps the rule meaningful; the
rest of SignalParameters (history and lookback sizes) stays fixed.
"""

from __future__ import annotations

from dataclasses import dataclass, fields, replace
from decimal import Decimal, InvalidOperation

from .signals import SignalParameters

DEFAULTS = SignalParameters()


@dataclass(frozen=True)
class Tunable:
    name: str
    group: str  # the signal kind it belongs to, or "all"
    label: str
    help: str
    low: Decimal
    high: Decimal
    step: Decimal
    integer: bool = False

    @property
    def default(self) -> Decimal | int:
        return getattr(DEFAULTS, self.name)


TUNABLES: tuple[Tunable, ...] = (
    Tunable("min_volume_share", "all", "Minimum bar volume", "A bar's volume as a share of the median of the previous 20 bars; quieter bars are not analysed.",
            Decimal("0.2"), Decimal("1.5"), Decimal("0.05")),
    Tunable("extreme_lookback_bars", "all", "Move extreme lookback", "Absorption and exhaustion need the bar to make the lowest low (bullish) or highest high (bearish) of this many previous bars.",
            Decimal(5), Decimal(30), Decimal(1), integer=True),
    Tunable("cooldown_bars", "all", "Repeat cooldown", "The same kind and direction is not reported again within this many bars.",
            Decimal(0), Decimal(10), Decimal(1), integer=True),
    Tunable("absorption_volume_ratio", "absorption", "Absorbed volume", "Aggressive volume in the absorbing row versus the bar's mean row volume.",
            Decimal("1.5"), Decimal("6"), Decimal("0.1")),
    Tunable("absorption_dominance", "absorption", "Aggressor dominance", "The aggressive side's share of that row's volume.",
            Decimal("0.5"), Decimal("0.9"), Decimal("0.01")),
    Tunable("absorption_rejection", "absorption", "Rejection", "How far the bar closes from the extreme, as a share of its range.",
            Decimal("0.2"), Decimal("0.8"), Decimal("0.01")),
    Tunable("exhaustion_extreme_share", "exhaustion", "Thin extreme", "Volume at the extreme row versus the bar's largest row: lower means a thinner, more exhausted extreme.",
            Decimal("0.02"), Decimal("0.3"), Decimal("0.01")),
    Tunable("trapped_confirm_bars", "trapped_traders", "Confirmation bars", "Bars within which price must move back through the stacked imbalance zone.",
            Decimal(1), Decimal(6), Decimal(1), integer=True),
    Tunable("divergence_min_delta_share", "delta_divergence", "Opposing delta", "The bar's delta against the price move, as a share of its volume.",
            Decimal("0.05"), Decimal("0.4"), Decimal("0.01")),
)
BY_NAME = {tunable.name: tunable for tunable in TUNABLES}
MAX_LENGTH = 400


class TuningError(ValueError):
    pass


def _value(tunable: Tunable, text: str) -> Decimal | int:
    try:
        value = Decimal(text.strip())
    except (InvalidOperation, ValueError) as exc:
        raise TuningError(f"{tunable.name} must be a number") from exc
    if not value.is_finite() or not tunable.low <= value <= tunable.high:
        raise TuningError(f"{tunable.name} must be between {tunable.low} and {tunable.high}")
    if value % tunable.step != 0:
        raise TuningError(f"{tunable.name} must be a multiple of {tunable.step}")
    return int(value) if tunable.integer else value.normalize()


def parse_tuning(text: str | None) -> dict[str, Decimal | int]:
    """The thresholds a tuning string sets that differ from the defaults. Raises TuningError on
    an unknown name, a repeated one, or a value out of range or off its step."""
    if not text or not text.strip():
        return {}
    if len(text) > MAX_LENGTH:
        raise TuningError("tuning is too long")
    values: dict[str, Decimal | int] = {}
    for part in text.split(","):
        name, separator, raw = part.partition("=")
        name = name.strip()
        tunable = BY_NAME.get(name)
        if not separator or tunable is None:
            raise TuningError(f"unknown signal setting {name!r}" if separator else f"expected name=value, got {part.strip()!r}")
        if name in values:
            raise TuningError(f"{name} is given twice")
        values[name] = _value(tunable, raw)
    return {name: value for name, value in values.items() if value != tunable_default(name)}


def tunable_default(name: str) -> Decimal | int:
    return BY_NAME[name].default


def canonical(values: dict[str, Decimal | int]) -> str:
    """The canonical tuning string of these values (defaults dropped, sorted by name)."""
    return ",".join(f"{name}={format(value, 'f') if isinstance(value, Decimal) else value}" for name, value in sorted(values.items()) if value != tunable_default(name))


def normalize(text: str | None) -> str:
    """The canonical form of a tuning string (raises TuningError when it is invalid)."""
    return canonical(parse_tuning(text))


def parameters_for(text: str | None) -> SignalParameters:
    """SignalParameters with the tuning applied (raises TuningError when it is invalid)."""
    values = parse_tuning(text)
    types = {field.name: field.type for field in fields(SignalParameters)}
    return replace(DEFAULTS, **{name: (int(value) if BY_NAME[name].integer else Decimal(value)) for name, value in values.items() if name in types})


def describe() -> list[dict[str, object]]:
    """The tunable thresholds for the terminal: names, groups, ranges, steps and defaults."""
    return [
        {"name": tunable.name, "group": tunable.group, "label": tunable.label, "help": tunable.help, "integer": tunable.integer,
         "min": format(tunable.low, "f"), "max": format(tunable.high, "f"), "step": format(tunable.step, "f"), "default": str(tunable.default)}
        for tunable in TUNABLES
    ]
