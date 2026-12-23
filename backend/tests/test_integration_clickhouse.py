"""Read-only checks of the footprint API against real trades stored in ClickHouse.

Opt in with ORDERFLOW_INTEGRATION=1 (and the usual CLICKHOUSE_* settings). Nothing is
written: each check recomputes the same numbers from the raw `trades` table and compares.
"""

import asyncio
import os
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

import app.api as api
from app.footprint import aggregation_to_units, bucket_price_units, price_to_units, session_start_for

pytestmark = pytest.mark.skipif(os.environ.get("ORDERFLOW_INTEGRATION") != "1", reason="set ORDERFLOW_INTEGRATION=1")

INTERVAL = "5m"
SECONDS = 300
CANDLES = 6


def closed_window() -> tuple[datetime, datetime]:
    """The last CANDLES fully closed 5m candles, so live inserts cannot change the answer."""
    now = int(datetime.now(timezone.utc).timestamp())
    end = now // SECONDS * SECONDS
    return datetime.fromtimestamp(end - CANDLES * SECONDS, timezone.utc), datetime.fromtimestamp(end, timezone.utc)


def raw_trades(start: datetime, end: datetime) -> list[tuple[datetime, Decimal, Decimal, str]]:
    ch = api.client()
    try:
        result = ch.query(
            """
            SELECT event_time, price, quantity, aggressor_side FROM trades
            WHERE symbol={symbol:String} AND exchange={exchange:String}
              AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
            ORDER BY event_time
            """,
            parameters={"symbol": api.settings.symbol, "exchange": api.DEFAULT_EXCHANGE, "start": start, "end": end},
        )
        return [
            (
                event_time if event_time.tzinfo else event_time.replace(tzinfo=timezone.utc),
                Decimal(str(price)),
                Decimal(str(quantity)),
                side,
            )
            for event_time, price, quantity, side in result.result_rows
        ]
    finally:
        ch.close()


def call_footprint(aggregation: Decimal, start: datetime, end: datetime) -> dict:
    return asyncio.run(
        api.footprint(
            symbol=api.settings.symbol, exchange=api.DEFAULT_EXCHANGE,
            interval=INTERVAL,
            candles=CANDLES,
            aggregation=str(aggregation),
            start=start,
            end=end,
            imbalance_ratio="3",
            stacked_minimum=3,
            value_area_percent="0.70",
            session_timezone="UTC",
            session_start_hour=0,
            include_sessions=True,
        )
    )


@pytest.fixture(scope="module")
def window():
    start, end = closed_window()
    trades = raw_trades(start, end)
    if not trades:
        pytest.skip("no stored trades in the last closed candles")
    return start, end, trades


@pytest.mark.parametrize("aggregation", api.DISPLAY_AGGREGATIONS, ids=str)
def test_footprint_matches_raw_trades(window, aggregation: Decimal) -> None:
    start, end, trades = window
    step_units = aggregation_to_units(aggregation)
    result = call_footprint(aggregation, start, end)
    assert len(result["bars"]) == CANDLES

    for bar in result["bars"]:
        bar_start = datetime.fromisoformat(bar["time"])
        in_bar = [trade for trade in trades if bar_start <= trade[0] < bar_start + timedelta(seconds=SECONDS)]
        bid = sum((qty for _, _, qty, side in in_bar if side == "SELL"), Decimal("0"))
        ask = sum((qty for _, _, qty, side in in_bar if side == "BUY"), Decimal("0"))
        rows = bar["rows"]
        assert sum((Decimal(row["bid"]) for row in rows), Decimal("0")) == bid
        assert sum((Decimal(row["ask"]) for row in rows), Decimal("0")) == ask
        assert Decimal(bar["delta"]) == ask - bid
        assert bar["trades"] == len(in_bar)
        if not in_bar:
            assert rows == [] and bar["open"] is None
            continue
        prices = [price for _, price, _, _ in in_bar]
        assert Decimal(bar["high"]) == max(prices)
        assert Decimal(bar["low"]) == min(prices)
        # Every raw trade lands in exactly the floor bucket the API reports.
        expected_rows = {bucket_price_units(price_to_units(price), step_units) for price in prices}
        assert {price_to_units(Decimal(row["price"])) for row in rows} == expected_rows
        assert all(price_to_units(Decimal(row["price"])) % step_units == 0 for row in rows)


def test_session_profile_covers_the_whole_session(window) -> None:
    start, end, _ = window
    result = call_footprint(Decimal("1.00"), start, end)
    profile = result["session_profiles"][-1]
    session_start = session_start_for(datetime.fromisoformat(result["bars"][-1]["time"]), "UTC", 0)
    assert datetime.fromisoformat(profile["start"]) == session_start
    session_trades = raw_trades(session_start, end)
    assert Decimal(profile["volume"]) == sum((qty for _, _, qty, _ in session_trades), Decimal("0"))


def test_session_cvd_matches_raw_delta_from_session_start(window) -> None:
    start, end, _ = window
    result = call_footprint(Decimal("1.00"), start, end)
    for bar in result["bars"]:
        bar_end = datetime.fromisoformat(bar["time"]) + timedelta(seconds=SECONDS)
        session_start = session_start_for(datetime.fromisoformat(bar["time"]), "UTC", 0)
        session_trades = raw_trades(session_start, bar_end)
        expected = sum((qty if side == "BUY" else -qty for _, _, qty, side in session_trades), Decimal("0"))
        assert Decimal(bar["session_cvd"]) == expected


def raw_books(start: datetime, end: datetime, table: str = "orderbook_snapshots") -> list[tuple[datetime, list, list, list, list]]:
    ch = api.client()
    try:
        result = ch.query(
            f"""
            SELECT event_time, bid_prices, bid_quantities, ask_prices, ask_quantities FROM {table}
            WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
              AND event_time >= {{start:DateTime64(3, 'UTC')}} AND event_time < {{end:DateTime64(3, 'UTC')}}
            """,
            parameters={"symbol": api.settings.symbol, "exchange": api.DEFAULT_EXCHANGE, "start": start, "end": end},
        )
        return [
            (t if t.tzinfo else t.replace(tzinfo=timezone.utc), bp, bq, ap, aq)
            for t, bp, bq, ap, aq in result.result_rows
        ]
    finally:
        ch.close()


@pytest.mark.parametrize("aggregation", [Decimal("0.10"), Decimal("1.00"), Decimal("5.00")], ids=str)
def test_heatmap_matches_raw_order_book_snapshots(aggregation: Decimal) -> None:
    now = int(datetime.now(timezone.utc).timestamp())
    end = datetime.fromtimestamp(now // 60 * 60, timezone.utc)  # last closed minute
    start = end - timedelta(minutes=2)
    books = raw_books(start, end)
    if not books:
        pytest.skip("no stored order book snapshots in the last closed minutes")
    slices, slice_seconds = 6, 10
    # Rows of $1 or more use the full-depth book in every slice where one was stored.
    if aggregation >= 1:
        depth = raw_books(start, end, "orderbook_depth")
        depth_slices = {int((book[0] - start).total_seconds() // slice_seconds) for book in depth}
        books = [book for book in books if int((book[0] - start).total_seconds() // slice_seconds) not in depth_slices] + depth
    result = asyncio.run(
        api.heatmap(symbol=api.settings.symbol, exchange=api.DEFAULT_EXCHANGE, interval="1m", candles=2, aggregation=str(aggregation),
                    slices=slices, start=start, end=end)
    )
    step_units = aggregation_to_units(aggregation)
    expected: dict[tuple[int, str], list[Decimal]] = {}
    counts: dict[int, int] = {}
    for event_time, bid_prices, bid_quantities, ask_prices, ask_quantities in books:
        index = int((event_time - start).total_seconds() // slice_seconds)
        counts[index] = counts.get(index, 0) + 1
        for side, prices, quantities in ((0, bid_prices, bid_quantities), (1, ask_prices, ask_quantities)):
            for price, quantity in zip(prices, quantities):
                row = bucket_price_units(price_to_units(Decimal(str(price))), step_units)
                key = (index, api.units_string(row))
                expected.setdefault(key, [Decimal("0"), Decimal("0")])[side] += Decimal(str(quantity))
    assert [item["snapshots"] for item in result["slices"]] == [counts.get(i, 0) for i in range(len(result["slices"]))]
    quantum = Decimal("0.00000001")
    actual = {(index, price): (Decimal(bid), Decimal(ask)) for index, price, bid, ask in result["cells"]}
    assert set(actual) == set(expected)
    for key, (bid_sum, ask_sum) in expected.items():
        n = counts[key[0]]
        assert actual[key] == ((bid_sum / n).quantize(quantum), (ask_sum / n).quantize(quantum))


def test_large_orders_match_raw_fills_grouped_by_time_and_side(window) -> None:
    start, end, trades = window
    result = asyncio.run(
        api.large_orders(symbol=api.settings.symbol, exchange=api.DEFAULT_EXCHANGE, interval=INTERVAL, candles=CANDLES, start=start, end=end,
                         min_quantity="0.05", limit=10000)
    )
    groups: dict[tuple[datetime, str], list[tuple[Decimal, Decimal]]] = {}
    for event_time, price, quantity, side in trades:
        groups.setdefault((event_time, side), []).append((price, quantity))
    expected = {
        (event_time.isoformat(), side): (sum(q for _, q in fills), len(fills), min(p for p, _ in fills), max(p for p, _ in fills))
        for (event_time, side), fills in groups.items()
        if sum(q for _, q in fills) >= Decimal("0.05")
    }
    actual = {
        (order["event_time"], order["aggressor_side"]): (Decimal(order["quantity"]), order["fills"], Decimal(order["low"]), Decimal(order["high"]))
        for order in result["orders"]
    }
    if result["truncated"]:
        # A busy half hour can hold more large orders than one response: the API keeps the newest
        # `limit`. Every order it returns must still match the raw fills, and none newer may be missing.
        assert len(actual) == 10000
        assert actual.items() <= expected.items()
        oldest_kept = min(datetime.fromisoformat(time) for time, _ in actual)
        newer = {key: value for key, value in expected.items() if datetime.fromisoformat(key[0]) > oldest_kept}
        assert newer.items() <= actual.items()
    else:
        assert actual == expected
    for order in result["orders"]:
        assert Decimal(order["low"]) <= Decimal(order["vwap"]) <= Decimal(order["high"])


def test_feed_gaps_match_silences_in_raw_order_book_stream() -> None:
    end = datetime.now(timezone.utc).replace(microsecond=0)
    start = end - timedelta(hours=6)
    result = asyncio.run(
        api.feed_gaps(symbol=api.settings.symbol, exchange=api.DEFAULT_EXCHANGE, interval="1h", candles=6, start=start, end=end, min_gap_seconds=10)
    )
    times = sorted({book[0] for book in raw_books(datetime.fromisoformat(result["range"]["start"]), datetime.fromisoformat(result["range"]["end"]))})
    if len(times) < 2:
        pytest.skip("not enough stored order book snapshots")
    expected = [
        (previous.isoformat(), following.isoformat())
        for previous, following in zip(times, times[1:])
        if (following - previous).total_seconds() >= 10
    ]
    assert [(gap["start"], gap["end"]) for gap in result["gaps"]] == expected


@pytest.mark.parametrize("slice_seconds,aggregation", [(10, "0.10"), (60, "1.00"), (300, "5.00")])
def test_heatmap_rollup_equals_raw_snapshot_scan(slice_seconds: int, aggregation: str) -> None:
    now = int(datetime.now(timezone.utc).timestamp())
    # Closed 10 s buckets only, so a live insert cannot land between the two queries.
    end = datetime.fromtimestamp((now - 20) // 300 * 300, timezone.utc)
    start = end - timedelta(hours=2)
    units = aggregation_to_units(Decimal(aggregation))
    kwargs = {"exchange": api.DEFAULT_EXCHANGE, "symbol": api.settings.symbol, "slice_seconds": slice_seconds, "start": start, "end": end, "aggregation_units": units}
    raw_counts, raw_cells = api.query_heatmap_raw(**kwargs)
    if not raw_counts:
        pytest.skip("no stored order book snapshots in the window")
    rollup_counts, rollup_cells = api.query_heatmap_rollup(**kwargs)
    assert rollup_counts == raw_counts
    assert sorted(rollup_cells) == sorted(raw_cells)


@pytest.mark.parametrize("tail_seconds", [3.25, 7, 42.5])
def test_heatmap_ending_mid_bucket_equals_raw_snapshot_scan(tail_seconds: float) -> None:
    """A replay clock ends mid-bucket: rollups plus the raw tail must equal a full raw scan."""
    now = int(datetime.now(timezone.utc).timestamp())
    aligned_end = datetime.fromtimestamp((now - 120) // 300 * 300, timezone.utc)
    start = aligned_end - timedelta(hours=1)
    end = aligned_end + timedelta(seconds=tail_seconds)
    kwargs = {"exchange": api.DEFAULT_EXCHANGE, "symbol": api.settings.symbol, "slice_seconds": 60, "start": start, "end": end,
              "aggregation_units": aggregation_to_units(Decimal("1"))}
    raw_counts, raw_cells = api.query_heatmap_raw(**kwargs)
    if not raw_counts:
        pytest.skip("no stored order book snapshots in the window")
    counts, cells = api.query_heatmap(**kwargs)
    assert counts == raw_counts
    assert sorted(cells) == sorted(raw_cells)


def call_signals(interval: str, candles: int, start: datetime, end: datetime) -> dict:
    return asyncio.run(
        api.signals(symbol=api.settings.symbol, exchange=api.DEFAULT_EXCHANGE, interval=interval, candles=candles, aggregation="1.00",
                    start=start, end=end, session_timezone="UTC", session_start_hour=0, tuning="")
    )


def test_signals_do_not_depend_on_the_requested_window() -> None:
    end = datetime.fromtimestamp(int(datetime.now(timezone.utc).timestamp()) // 300 * 300 - 3600, timezone.utc)
    wide = call_signals("5m", 60, end - timedelta(minutes=5 * 60), end)
    narrow = call_signals("5m", 20, end - timedelta(minutes=5 * 20), end)
    if not wide["signals"]:
        pytest.skip("no signals in the window")
    overlap = [signal for signal in wide["signals"] if datetime.fromisoformat(signal["time"]) >= end - timedelta(minutes=5 * 20)]
    assert narrow["signals"] == overlap
    assert not any(signal["provisional"] for signal in wide["signals"]), "closed historical bars are never provisional"


def test_signal_evidence_matches_the_footprint_rows() -> None:
    end = datetime.fromtimestamp(int(datetime.now(timezone.utc).timestamp()) // 300 * 300 - 3600, timezone.utc)
    start = end - timedelta(hours=8)
    result = call_signals("5m", 96, start, end)
    footprint = asyncio.run(
        api.footprint(symbol=api.settings.symbol, exchange=api.DEFAULT_EXCHANGE, interval="5m", candles=96, aggregation="1.00", start=start, end=end,
                      imbalance_ratio="3", stacked_minimum=3, value_area_percent="0.70", session_timezone="UTC",
                      session_start_hour=0, include_sessions=False)
    )
    rows = {(bar["time"], row["price"]): row for bar in footprint["bars"] for row in bar["rows"]}
    bars = {bar["time"]: bar for bar in footprint["bars"]}
    checked = 0
    for signal in result["signals"]:
        bar = bars[signal["time"]]
        if signal["kind"] == "absorption":
            row = rows[(signal["time"], signal["price"])]
            side = "bid" if signal["direction"] == "bullish" else "ask"
            assert Decimal(signal["evidence"]["row_aggressive_volume"]) == Decimal(row[side])
            assert Decimal(signal["evidence"]["row_volume"]) == Decimal(row["volume"])
            checked += 1
        if signal["kind"] == "delta_divergence":
            assert Decimal(signal["evidence"]["bar_delta"]) == Decimal(bar["delta"])
            checked += 1
        if signal["kind"] == "liquidity_sweep":
            assert (Decimal(bar["high"]) > Decimal(signal["price"])) if signal["direction"] == "bearish" else (Decimal(bar["low"]) < Decimal(signal["price"]))
            checked += 1
    if not checked:
        pytest.skip("no absorption, divergence or sweep signals to check in the window")


def test_backtest_on_clickhouse_prices_equals_the_in_memory_reference() -> None:
    """The SQL price source must give exactly the trades the reference list source gives."""
    from app.markets import MARKETS
    from app.research import ListPriceSource, StrategyRules, run_backtest
    from app.research_api import ChunkedPriceSource, ClickHousePriceSource
    from app.signals import SignalParameters, detect_signals

    market = MARKETS[(api.DEFAULT_EXCHANGE, api.DEFAULT_SYMBOL)]
    end_epoch = int(datetime.now(timezone.utc).timestamp()) // 60 * 60 - 600
    start_epoch = end_epoch - 12 * 3600
    bars = asyncio.run(
        api.load_signal_bars(
            exchange=market.exchange, symbol=market.symbol, seconds=60, first_epoch=start_epoch, end_epoch=end_epoch,
            aggregation_units=aggregation_to_units(Decimal("1")), parameters=SignalParameters(),
        )
    )
    signals = [signal for signal in detect_signals(bars) if signal.time.timestamp() >= start_epoch]
    if len(signals) < 5:
        pytest.skip("too few signals in the window")
    start = datetime.fromtimestamp(start_epoch - 3600, timezone.utc)
    end = datetime.fromtimestamp(end_epoch, timezone.utc)
    ch = api.client()
    try:
        rows = ch.query(
            """SELECT event_time, price FROM trades WHERE exchange={exchange:String} AND symbol={symbol:String}
               AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}""",
            parameters={"exchange": market.exchange, "symbol": market.symbol, "start": start, "end": end},
        ).result_rows
    finally:
        ch.close()
    reference = ListPriceSource([(api._utc(time), Decimal(str(price))) for time, price in rows])
    for rules in (
        StrategyRules(kinds=frozenset({"absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"}), slippage_ticks=1),
        StrategyRules(kinds=frozenset({"absorption", "liquidity_sweep"}), stop_mode="fixed", stop_distance=Decimal("25"), target_r=Decimal("1.5"), target_fill="touch"),
    ):
        expected = run_backtest(bars, signals, rules, reference, tick=market.price_tick, data_end=end)
        assert expected.trades, "the window should produce trades"
        for source in (ClickHousePriceSource(market), ChunkedPriceSource(market)):
            try:
                from_sql = run_backtest(bars, signals, rules, source, tick=market.price_tick, data_end=end)
            finally:
                source.close()
            assert from_sql.trades == expected.trades, type(source).__name__
            assert from_sql.skipped == expected.skipped, type(source).__name__


def test_research_endpoints_on_stored_data() -> None:
    from app import research_api

    end = datetime.fromtimestamp(int(datetime.now(timezone.utc).timestamp()) // 300 * 300, timezone.utc)
    start = end - timedelta(hours=24)
    stats = asyncio.run(research_api.signal_stats(exchange=api.DEFAULT_EXCHANGE, symbol=api.DEFAULT_SYMBOL, interval="5m", aggregation="1", start=start, end=end, horizons="1,3,6", tuning=""))
    assert stats["coverage"]["bars"] == 288
    assert {group["direction"] for group in stats["groups"]} <= {"bullish", "bearish"}
    baseline = stats["baseline"]["bullish"]["1"]
    down = stats["baseline"]["bearish"]["1"]
    # Bullish and bearish baselines are the same moves with opposite signs.
    assert baseline["count"] == down["count"] and abs(baseline["mean_move"] + down["mean_move"]) < 1e-6
    result = asyncio.run(research_api.backtest(research_api.BacktestRequest(exchange=api.DEFAULT_EXCHANGE, interval="5m", start=start, end=end)))
    summary = result["summary"]
    assert summary["trades"] == len(result["trades"]) == len(result["equity_curve"])
    assert result["signals_considered"] == summary["trades"] + sum(result["skipped"].values())
    if result["trades"]:
        assert Decimal(result["equity_curve"][-1]["net"]) == Decimal(summary["net"])


def test_trade_id_gaps_equal_a_row_by_row_scan_of_the_raw_payload_ids() -> None:
    """The block-based gap check must find exactly what a full ordered scan of the IDs in
    the raw payloads finds, and the agg_trade_id column must equal those IDs."""
    end = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(minutes=1)
    start = end - timedelta(hours=36)
    gaps, duplicates = api.query_trade_id_gaps(exchange=api.DEFAULT_EXCHANGE, symbol=api.settings.symbol, start=start, end=end)
    ch = api.client()
    try:
        window = """FROM trades WHERE exchange={exchange:String} AND symbol={symbol:String}
                    AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}"""
        parameters = {"exchange": api.DEFAULT_EXCHANGE, "symbol": api.settings.symbol, "start": start, "end": end}
        total, mismatched, distinct = ch.query(
            f"SELECT count(), countIf(agg_trade_id != JSONExtractUInt(raw_payload, 'a')), uniqExact(JSONExtractUInt(raw_payload, 'a')) {window}",
            parameters=parameters,
        ).result_rows[0]
        if not total:
            pytest.skip("no stored trades in the window")
        expected = ch.query(
            f"""
            SELECT previous_time, event_time, id - previous_id - 1 FROM (
              SELECT id, event_time,
                     lagInFrame(id) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous_id,
                     lagInFrame(event_time) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous_time
              FROM (SELECT DISTINCT JSONExtractUInt(raw_payload, 'a') AS id, event_time {window})
            ) WHERE previous_id > 0 AND id > previous_id + 1 ORDER BY id
            """,
            parameters=parameters,
        ).result_rows
    finally:
        ch.close()
    assert mismatched == 0
    assert duplicates == total - distinct
    assert gaps == sorted((api._utc(before), api._utc(after), int(missing)) for before, after, missing in expected)


@pytest.mark.parametrize("seconds,aggregation", [(60, "0.1"), (300, "1"), (3600, "10")])
def test_rollup_queries_equal_raw_trade_queries(seconds: int, aggregation: str) -> None:
    """footprint_1m / bars_1m (fed by materialized views) must give exactly what the raw
    trades give, including partial minutes at both ends and minutes filled live by the
    views. The window ends 75.5 s ago (not on a minute) so no trade lands between the reads."""
    if not api.trade_rollups_ready():
        pytest.skip("trade rollups not backfilled yet")
    now = datetime.now(timezone.utc) - timedelta(seconds=75.5)
    start = now - timedelta(hours=6, seconds=37.25)  # not minute-aligned
    units = aggregation_to_units(Decimal(aggregation))
    kwargs = {"exchange": api.DEFAULT_EXCHANGE, "symbol": api.settings.symbol}

    def results():
        return (
            api.query_aggregated_rows(**kwargs, seconds=seconds, start=start, end=now, aggregation_units=units),
            api.query_bar_stats(**kwargs, seconds=seconds, start=start, end=now),
            api.query_delta(**kwargs, start=start, end=now),
            api.query_price_profile(**kwargs, start=start, end=now, aggregation_units=units),
        )

    assert api.rollup_split(start, now) != (now, now), "the window must include rollup minutes"
    from_rollups = results()
    saved = dict(api._rollup_state)
    api._rollup_state.update(ready=False, checked=float("inf"))  # force raw-only reads
    try:
        assert api.rollup_split(start, now) == (now, now)
        from_raw = results()
    finally:
        api._rollup_state.clear()
        api._rollup_state.update(saved)
    assert from_rollups[0] == from_raw[0]
    assert from_rollups[1] == from_raw[1]
    assert from_rollups[2] == from_raw[2]
    assert from_rollups[3] == from_raw[3]


def test_rollup_totals_match_raw_trades_for_closed_days() -> None:
    if not api.trade_rollups_ready():
        pytest.skip("trade rollups not backfilled yet")
    ch = api.client()
    try:
        raw = ch.query("""SELECT toDate(event_time) d, count(), sum(quantity), sumIf(quantity, aggressor_side = 'BUY')
                          FROM trades WHERE event_time < toStartOfDay(now()) GROUP BY d ORDER BY d""").result_rows
        rolled = ch.query("""SELECT toDate(minute) d, sum(bid_trades + ask_trades), sum(bid_qty + ask_qty), sum(ask_qty)
                             FROM footprint_1m WHERE minute < toStartOfDay(now()) GROUP BY d ORDER BY d""").result_rows
        bars = ch.query("SELECT toDate(minute) d, sum(trades) FROM bars_1m WHERE minute < toStartOfDay(now()) GROUP BY d ORDER BY d").result_rows
    finally:
        ch.close()
    assert raw and [(d, int(n), q, b) for d, n, q, b in raw] == [(d, int(n), q, b) for d, n, q, b in rolled]
    assert [(d, int(n)) for d, n, _, _ in raw] == [(d, int(n)) for d, n in bars]


@pytest.mark.parametrize("slice_seconds,aggregation", [(10, "1.00"), (60, "10.00")])
def test_full_depth_heatmap_rollup_equals_raw_depth_scan(slice_seconds: int, aggregation: str) -> None:
    """The full-depth book's 10 s rollups must equal a scan of the stored $1-row books."""
    now = int(datetime.now(timezone.utc).timestamp())
    end = datetime.fromtimestamp((now - 20) // 10 * 10, timezone.utc)
    start = end - timedelta(minutes=30)
    kwargs = {"exchange": api.DEFAULT_EXCHANGE, "symbol": api.settings.symbol, "slice_seconds": slice_seconds, "start": start, "end": end,
              "aggregation_units": aggregation_to_units(Decimal(aggregation)), "tables": api.FULL_DEPTH}
    raw_counts, raw_cells = api.query_heatmap_raw(**kwargs)
    if not raw_counts:
        pytest.skip("no full-depth books stored in the window")
    rollup_counts, rollup_cells = api.query_heatmap_rollup(**kwargs)
    assert rollup_counts == raw_counts
    assert sorted(rollup_cells) == sorted(raw_cells)


def test_stored_depth_rows_are_whole_dollars_sorted_and_uncrossed() -> None:
    stored = api.query_depth_levels(exchange=api.DEFAULT_EXCHANGE, symbol=api.settings.symbol, at=None)
    if stored is None:
        pytest.skip("no full-depth books stored yet")
    _, bids, asks = stored
    assert bids and asks
    assert all(price == price.to_integral_value() for price, _ in bids + asks)
    assert [price for price, _ in bids] == sorted((price for price, _ in bids), reverse=True)
    assert [price for price, _ in asks] == sorted(price for price, _ in asks)
    assert bids[0][0] <= asks[0][0], "the best bid row cannot be above the best ask row"


def test_vwap_moments_from_rollups_equal_raw_trades() -> None:
    """Volume-weighted price moments (VWAP, deviation) from the rollups must equal a raw scan
    (floats summed in a different order: compared to 1e-9 relative)."""
    if not api.trade_rollups_ready():
        pytest.skip("trade rollups not backfilled yet")
    end = datetime.now(timezone.utc) - timedelta(seconds=75.5)
    start = end - timedelta(hours=3, seconds=11.5)
    kwargs = {"exchange": api.DEFAULT_EXCHANGE, "symbol": api.settings.symbol, "seconds": 300, "start": start, "end": end}
    from_rollups = api.query_bar_moments(**kwargs)
    saved = dict(api._rollup_state)
    api._rollup_state.update(ready=False, checked=float("inf"))
    try:
        from_raw = api.query_bar_moments(**kwargs)
    finally:
        api._rollup_state.clear()
        api._rollup_state.update(saved)
    assert from_rollups.keys() == from_raw.keys() and from_raw
    for bucket, values in from_raw.items():
        for rolled, raw in zip(from_rollups[bucket], values):
            assert rolled == pytest.approx(raw, rel=1e-9)


def test_forming_bar_query_equals_the_bar_path_and_its_watermark_is_exact() -> None:
    """query_forming_bar (one query, raw trades) must give the same rows, OHLC and trade count as
    the rollup + raw path the footprint uses, and its trade ID must be the highest one stored."""
    start, end = closed_window()
    bar_start, bar_end = end - timedelta(seconds=SECONDS), end
    for aggregation in (Decimal("0.10"), Decimal("1.00"), Decimal("10.00")):
        units = aggregation_to_units(aggregation)
        last_id, stats, levels, moments = api.query_forming_bar(
            exchange=api.DEFAULT_EXCHANGE, symbol=api.settings.symbol, start=bar_start, end=bar_end, aggregation_units=units,
        )
        rows = api.query_aggregated_rows(
            exchange=api.DEFAULT_EXCHANGE, symbol=api.settings.symbol, seconds=SECONDS, start=bar_start, end=bar_end, aggregation_units=units,
        )
        assert [(level.price_units, level.bid, level.ask) for level in levels] == [(price, bid, ask) for _, price, bid, ask in rows]
        expected_stats = api.query_bar_stats(exchange=api.DEFAULT_EXCHANGE, symbol=api.settings.symbol, seconds=SECONDS, start=bar_start, end=bar_end)
        assert stats == expected_stats[bar_start]
        expected_moments = api.query_moments(exchange=api.DEFAULT_EXCHANGE, symbol=api.settings.symbol, start=bar_start, end=bar_end)
        assert moments == pytest.approx(expected_moments, rel=1e-9)
    ch = api.client()
    try:
        stored_max = ch.query(
            "SELECT max(agg_trade_id) FROM trades WHERE symbol={symbol:String} AND exchange={exchange:String} "
            "AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}",
            parameters={"symbol": api.settings.symbol, "exchange": api.DEFAULT_EXCHANGE, "start": bar_start, "end": bar_end},
        ).result_rows[0][0]
    finally:
        ch.close()
    assert last_id == stored_max


def test_every_feed_reads_its_resume_point_at_once_through_one_storage_client() -> None:
    """On startup each market's feed asks for its last stored trade at the same moment, through
    the storage's one client; a ClickHouse session would refuse the second query."""
    from types import SimpleNamespace

    from app.markets import DEFAULT_MARKET
    from app.providers.binance import BinanceFeed
    from app.storage import new_clickhouse_client

    client = new_clickhouse_client()
    storage = SimpleNamespace(ch=client)
    # The same market several times: the race needs concurrent queries, not distinct symbols.
    feeds = [BinanceFeed(storage, DEFAULT_MARKET) for _ in range(6)]

    async def resume_all() -> None:
        await asyncio.gather(*(feed.resume() for feed in feeds))

    try:
        asyncio.run(resume_all())
    finally:
        client.close()
    assert len({feed.last_id for feed in feeds}) == 1 and feeds[0].last_id is not None
