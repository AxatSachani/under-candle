"""Replay pulled-wall detection over recorded history, to calibrate the rules.

Runs the recorder's own PulledWallDetector over the stored full-depth books (orderbook_depth: the
whole maintained book in $1 rows, every BINANCE_DEPTH_STORE_SECONDS) and the stored trades, in
event-time order, for one or more rule sets, and reports how often each fires and what it found.

Approximations, compared with the live recorder:
- books every 2 s instead of every 0.5 s: a pull is seen at most 2 s late, and a wall that came
  and went between two stored books is not seen at all;
- the stored rows are $1, so only a market whose detection row is $1 can be replayed (BTCUSDT:
  tick 0.1 x 10 ticks);
- trades are merged by exchange time (live, they arrive by stream), so the settle delay is moot.

Reads in chunks with few threads; it shares the live ClickHouse with the recorder.

    PYTHONPATH=backend backend/.venv/bin/python backend/scripts/pulled_walls_replay.py --hours 6 \\
        --rules '{}' --rules '{"wall_multiple": 15, "min_wall_usd": 1000000}'
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import clickhouse_connect

from app.config import settings
from app.markets import MARKETS
from app.providers.pulled_walls import RULES, UNIT, PulledWall, PulledWallDetector

CHUNK = timedelta(minutes=30)
# A longer pause between stored books means the recorder was down or its book rebuilding.
BOOK_GAP_SECONDS = 6
READ_SETTINGS = {"max_threads": 2}


def units(value: Decimal) -> int:
    return int(value * UNIT)


def replay(client, exchange: str, symbol: str, tick: Decimal, start: datetime, end: datetime, rule_sets: list) -> list[list[PulledWall]]:
    detectors = [PulledWallDetector(units(tick), rules) for rules in rule_sets]
    row_units = detectors[0].row_units
    if row_units != UNIT:
        sys.exit(f"{symbol}: detection rows are {Decimal(row_units) / UNIT}, stored depth rows are $1; cannot replay")
    found: list[list[PulledWall]] = [[] for _ in rule_sets]
    previous_ms: int | None = None
    parameters = {"exchange": exchange, "symbol": symbol}
    cursor = start
    while cursor < end:
        until = min(cursor + CHUNK, end)
        span = {**parameters, "start": cursor, "end": until}
        where = ("exchange = {exchange:String} AND symbol = {symbol:String} "
                 "AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}")
        books = client.query(f"SELECT event_time, bid_prices, bid_quantities, ask_prices, ask_quantities FROM orderbook_depth WHERE {where} ORDER BY event_time",
                             parameters=span, settings=READ_SETTINGS).result_rows
        trades = client.query(f"SELECT event_time, price, quantity, aggressor_side FROM trades WHERE {where} ORDER BY event_time",
                              parameters=span, settings=READ_SETTINGS).result_rows
        next_trade = 0
        for when, bid_prices, bid_quantities, ask_prices, ask_quantities in books:
            time_ms = int(when.replace(tzinfo=timezone.utc).timestamp() * 1000)
            while next_trade < len(trades) and trades[next_trade][0] <= when:
                _, price, quantity, aggressor = trades[next_trade]
                for detector in detectors:
                    detector.on_trade(units(price), units(quantity), aggressor)
                next_trade += 1
            if previous_ms is not None and time_ms - previous_ms > BOOK_GAP_SECONDS * 1000:
                for detector in detectors:
                    detector.reset()
            previous_ms = time_ms
            if not bid_prices or not ask_prices:
                continue
            bids = {units(price): units(quantity) for price, quantity in zip(bid_prices, bid_quantities)}
            asks = {units(price): units(quantity) for price, quantity in zip(ask_prices, ask_quantities)}
            # The deepest stored row on each side holds the deepest level, so it is only partly known.
            bid_floor = min(bids) + row_units
            ask_ceiling = max(asks) - units(tick)
            for detector, events in zip(detectors, found):
                events.extend(detector.on_book(time_ms, bids, asks, bid_floor, ask_ceiling))
        cursor = until
    return found


def summary(events: list[PulledWall], hours: float) -> dict[str, object]:
    usd = [event.size_before_units / UNIT * event.mid_units / UNIT for event in events]
    return {
        "events": len(events), "per_hour": round(len(events) / hours, 1),
        "bid": sum(event.side == "bid" for event in events), "ask": sum(event.side == "ask" for event in events),
        "median_usd": round(statistics.median(usd)) if usd else None, "max_usd": round(max(usd)) if usd else None,
        "median_btc_before": round(statistics.median(event.size_before_units / UNIT for event in events), 3) if events else None,
        # Several walls confirmed at the same instant look like a quote refresh, not one decision.
        "same_instant_share": round(sum(1 for event in events if sum(other.time_ms == event.time_ms for other in events) > 1) / len(events), 2) if events else None,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--symbol", default="BTCUSDT")
    parser.add_argument("--hours", type=float, default=6)
    parser.add_argument("--start", help="ISO time (UTC); default: --hours before now")
    parser.add_argument("--end", help="ISO time (UTC); default: now")
    parser.add_argument("--rules", action="append", default=[], help="JSON overrides of the current rules (repeatable)")
    parser.add_argument("--list", type=int, default=0, help="also print the first N events of each rule set")
    args = parser.parse_args()
    market = next(market for market in MARKETS.values() if market.symbol == args.symbol)
    end = datetime.fromisoformat(args.end).astimezone(timezone.utc) if args.end else datetime.now(timezone.utc)
    start = datetime.fromisoformat(args.start).astimezone(timezone.utc) if args.start else end - timedelta(hours=args.hours)
    rule_sets = [replace(RULES, **json.loads(text)) for text in (args.rules or ["{}"])]
    client = clickhouse_connect.get_client(host=settings.clickhouse_host, port=settings.clickhouse_port, username=settings.clickhouse_user,
                                           password=settings.clickhouse_password, database=settings.clickhouse_database, autogenerate_session_id=False)
    found = replay(client, market.exchange, market.symbol, market.price_tick, start, end, rule_sets)
    hours = (end - start).total_seconds() / 3600
    for text, events in zip(args.rules or ["{}"], found):
        print(json.dumps({"rules": json.loads(text), **summary(events, hours)}))
        for event in events[:args.list]:
            print("   ", datetime.fromtimestamp(event.time_ms / 1000, timezone.utc).isoformat(), event.side, event.row_units / UNIT,
                  f"{event.size_before_units / UNIT:g} -> {event.size_after_units / UNIT:g}", f"rested {event.rested_ms / 1000:.0f}s",
                  f"{event.formed_distance_bps}->{event.distance_bps} bps", f"traded {event.traded_units / UNIT:g}")


if __name__ == "__main__":
    main()
