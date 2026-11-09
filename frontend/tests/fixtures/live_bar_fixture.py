"""Writes live-bar.json: random trades and the bar backend/app/footprint.py builds from them.

tests/live-bar.test.ts replays the trades through app/components/live-bar.ts and must produce
the same rows, flags, POC and value area. Regenerate after changing either implementation:
    cd backend && .venv312/bin/python ../frontend/tests/fixtures/live_bar_fixture.py
"""
import json
import random
import sys
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "backend"))
from app.api import serialize_level, units_string  # noqa: E402
from app.footprint import PriceLevel, aggregation_to_units, bucket_price_units, build_bar, price_to_units  # noqa: E402

random.seed(20261108)
cases = []
for index, (step, ratio, stacked, value_area, count, spread) in enumerate([
    ("0.1", "3", 3, "0.70", 40, 3),
    ("1", "3", 3, "0.70", 300, 25),
    ("10", "2.5", 2, "0.70", 600, 120),
    ("25", "3", 3, "0.68", 200, 300),
    ("1", "1.5", 4, "1", 120, 8),
    ("0.5", "3", 3, "0.70", 1, 1),
]):
    trades = []
    centre = Decimal("76000")
    for n in range(count):
        price = centre + Decimal(random.randint(-spread * 10, spread * 10)) / 10
        quantity = Decimal(random.choice(["0.001", "0.002", "0.010", "0.125", "0.5", "1.234", "3"]))
        if index == 4 and n % 7 == 0:  # equal volumes on neighbouring rows: tie rules
            price, quantity = centre + Decimal(n % 3), Decimal("1")
        trades.append({"price": format(price.normalize(), "f"), "quantity": format(quantity.normalize(), "f"), "buy": random.random() < 0.5})
    units = aggregation_to_units(Decimal(step))
    rows: dict[int, list[Decimal]] = {}
    for trade in trades:
        bucket = bucket_price_units(price_to_units(Decimal(trade["price"])), units)
        bid_ask = rows.setdefault(bucket, [Decimal(0), Decimal(0)])
        bid_ask[1 if trade["buy"] else 0] += Decimal(trade["quantity"])
    bar = build_bar(
        datetime(2026, 1, 1, tzinfo=timezone.utc), [PriceLevel(price, bid, ask) for price, (bid, ask) in rows.items()],
        price_step_units=units, imbalance_ratio=Decimal(ratio), stacked_minimum=stacked, value_area_percent=Decimal(value_area),
    )
    cases.append({
        "step": step, "ratio": ratio, "stacked": stacked, "value_area": value_area, "trades": trades,
        "expected": {
            "rows": [serialize_level(level) for level in bar.levels],
            "poc": units_string(bar.poc_units), "vah": units_string(bar.vah_units), "val": units_string(bar.val_units),
            "volume": format(bar.volume.normalize(), "f"), "delta": format(bar.delta.normalize(), "f"),
        },
    })
Path(__file__).with_name("live-bar.json").write_text(json.dumps(cases, indent=1) + "\n")
print(f"{len(cases)} cases, {sum(len(case['trades']) for case in cases)} trades")
