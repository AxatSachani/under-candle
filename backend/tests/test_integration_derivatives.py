"""The derivatives queries against a real ClickHouse, in a throwaway database with known rows."""

import os
import secrets
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import clickhouse_connect
import pytest

from app.config import settings
from app.derivatives_api import query_derivatives, query_liquidations, query_pulled_walls
from app.providers.icebergs import ICEBERG_COLUMNS, IcebergCandidate
from app.providers.pulled_walls import PULLED_WALL_COLUMNS, RULES, PulledWall

pytestmark = pytest.mark.skipif(os.environ.get("ORDERFLOW_INTEGRATION") != "1", reason="set ORDERFLOW_INTEGRATION=1")
SCHEMAS = [Path(__file__).resolve().parents[1] / "sql" / name for name in ("009_derivatives.sql", "010_pulled_walls.sql", "011_iceberg_candidates.sql")]
T0 = datetime(2026, 11, 9, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def database():
    name = f"orderflow_test_{secrets.token_hex(4)}"
    admin = clickhouse_connect.get_client(host=settings.clickhouse_host, port=settings.clickhouse_port, username=settings.clickhouse_user,
                                          password=settings.clickhouse_password, autogenerate_session_id=False)
    admin.command(f"CREATE DATABASE {name}")
    for schema in SCHEMAS:
        text = "\n".join(line for line in schema.read_text().splitlines() if not line.strip().startswith("--")).replace("orderflow.", f"{name}.")
        for statement in filter(None, (part.strip() for part in text.split(";"))):
            admin.command(statement)
    client = clickhouse_connect.get_client(host=settings.clickhouse_host, port=settings.clickhouse_port, username=settings.clickhouse_user,
                                           password=settings.clickhouse_password, database=name, autogenerate_session_id=False)
    try:
        yield client
    finally:
        admin.command(f"DROP DATABASE IF EXISTS {name}")


def test_liquidations_are_totalled_per_candle_by_side(database) -> None:
    rows = [
        # (offset s, side, avg price, quantity): candle 12:00 has two long and one short liquidation.
        (10, "SELL", "74000.0", "0.5"), (70, "SELL", "73900.0", "1.25"), (200, "BUY", "74100.0", "2"),
        # 12:05: one short; 12:10 is outside a 2-candle window starting 12:00.
        (330, "BUY", "74200.0", "0.1"), (610, "SELL", "73000.0", "9"),
    ]
    database.insert("liquidations", [[T0 + timedelta(seconds=offset), T0, "BINANCE_USDM", "BTCUSDT", side, Decimal(price), Decimal(price), Decimal(quantity), "FILLED", "{}"]
                                     for offset, side, price, quantity in rows],
                    column_names=["event_time", "received_at", "exchange", "symbol", "side", "price", "avg_price", "quantity", "status", "raw_payload"])
    orders, bars = query_liquidations(exchange="BINANCE_USDM", symbol="BTCUSDT", start=T0, end=T0 + timedelta(minutes=10), seconds=300, min_usd=Decimal("0"), limit=100, ch=database)
    assert [(side, quantity) for _, side, _, quantity in orders] == [("BUY", Decimal("0.1")), ("BUY", Decimal("2")), ("SELL", Decimal("1.25")), ("SELL", Decimal("0.5"))]
    first, second = bars
    assert first[0].replace(tzinfo=timezone.utc) == T0 and first[1:3] == (Decimal("1.75"), Decimal("2"))
    assert first[3] == Decimal("74000.0") * Decimal("0.5") + Decimal("73900.0") * Decimal("1.25") and first[4] == Decimal("148200.0")
    assert first[5:] == (2, 1) and second[1:3] == (Decimal("0"), Decimal("0.1"))
    # The value filter keeps only orders worth at least min_usd (totals are unaffected).
    orders, _ = query_liquidations(exchange="BINANCE_USDM", symbol="BTCUSDT", start=T0, end=T0 + timedelta(minutes=10), seconds=300, min_usd=Decimal("50000"), limit=100, ch=database)
    assert [quantity for *_, quantity in orders] == [Decimal("2"), Decimal("1.25")]


def test_open_interest_and_funding_take_each_candles_last_reading(database) -> None:
    interest = [
        # Before the window (for the first candle's change), then 5-minute history, then 10 s live readings.
        (T0 - timedelta(minutes=5), "80000", "history"), (T0, "80100", "history"),
        (T0 + timedelta(minutes=5), "80200", "history"), (T0 + timedelta(minutes=5, seconds=10), "80250", "live"),
        (T0 + timedelta(minutes=9, seconds=50), "80300", "live"),
    ]
    database.insert("open_interest", [[when, "BINANCE_USDM", "BTCUSDT", Decimal(value), source] for when, value, source in interest],
                    column_names=["event_time", "exchange", "symbol", "open_interest", "source"])
    database.insert("mark_prices", [[T0 + timedelta(seconds=offset), "BINANCE_USDM", "BTCUSDT", Decimal(mark), Decimal(index), Decimal(rate), T0 + timedelta(hours=4)]
                                    for offset, mark, index, rate in [(1, "74000", "74010", "0.0001"), (299, "74050", "74060", "0.00012"), (301, "74100", "74090", "0.00013")]],
                    column_names=["event_time", "exchange", "symbol", "mark_price", "index_price", "funding_rate", "next_funding_time"])
    database.insert("funding_settlements", [[T0 + timedelta(minutes=8), "BINANCE_USDM", "BTCUSDT", Decimal("0.0001"), Decimal("74080")]],
                    column_names=["event_time", "exchange", "symbol", "funding_rate", "mark_price"])
    bars, before, marks, settlements = query_derivatives(exchange="BINANCE_USDM", symbol="BTCUSDT", start=T0, end=T0 + timedelta(minutes=10), seconds=300, ch=database)
    assert before == Decimal("80000")
    assert [value for _, value in bars] == [Decimal("80100"), Decimal("80300")]  # the last reading in each candle, live or history
    assert [(mark, index, rate) for _, mark, index, rate, _ in marks] == [(Decimal("74050"), Decimal("74060"), Decimal("0.00012")), (Decimal("74100"), Decimal("74090"), Decimal("0.00013"))]
    assert [(rate, mark) for _, rate, mark in settlements] == [(Decimal("0.0001"), Decimal("74080"))]


def test_flow_per_candle_equals_raw_trades_exactly() -> None:
    """Rollup minutes plus raw edges sum to exactly what the raw trades give, per candle, for a
    window that starts and ends mid-minute (so both paths are used)."""
    import app.api as api
    from app.derivatives_api import query_flow

    end = datetime.now(timezone.utc).replace(second=17, microsecond=250_000) - timedelta(minutes=3)
    start = end - timedelta(minutes=47, seconds=31)
    flow = query_flow(exchanges=("BINANCE_USDM",), symbol="BTCUSDT", start=start, end=end, seconds=300)
    raw = api.client().query(
        """SELECT toDateTime(toStartOfInterval(event_time, INTERVAL 300 SECOND), 'UTC') AS bucket,
                  sumIf(quantity, aggressor_side = 'SELL'), sumIf(quantity, aggressor_side = 'BUY')
           FROM trades WHERE exchange = 'BINANCE_USDM' AND symbol = 'BTCUSDT'
             AND event_time >= {start:DateTime64(3, 'UTC')} AND event_time < {end:DateTime64(3, 'UTC')}
           GROUP BY bucket ORDER BY bucket""",
        parameters={"start": start, "end": end},
    ).result_rows
    assert raw, "no recorded trades in the window"
    assert [(bucket, sold, bought) for _, bucket, sold, bought in flow] == [(bucket.replace(tzinfo=timezone.utc), Decimal(sold), Decimal(bought)) for bucket, sold, bought in raw]


def test_pulled_walls_round_trip_from_the_detector_row_to_the_window_query(database) -> None:
    U = 100_000_000
    events = [
        PulledWall(time_ms=int((T0 + timedelta(seconds=offset)).timestamp() * 1000), side=side, row_units=row * U, row_size_units=U,
                   size_before_units=20 * U, size_after_units=U // 2, rested_ms=12_500, distance_bps=3.33, formed_distance_bps=6.66,
                   traded_units=U // 10, mid_units=75_005 * U)
        for offset, side, row in ((30, "bid", 74_980), (90, "ask", 75_030), (900, "bid", 74_900))  # the last is outside the window
    ]
    database.insert("pulled_walls", [event.row("BINANCE_USDM", "BTCUSDT") for event in events], column_names=PULLED_WALL_COLUMNS)
    rows = query_pulled_walls(exchange="BINANCE_USDM", symbol="BTCUSDT", start=T0, end=T0 + timedelta(minutes=10), limit=100, ch=database)
    assert [(row[0].replace(tzinfo=timezone.utc), row[1], row[2]) for row in rows] == [
        (T0 + timedelta(seconds=30), "bid", Decimal("74980")), (T0 + timedelta(seconds=90), "ask", Decimal("75030")),
    ]
    first = rows[0]
    assert first[4:7] == (Decimal("20"), Decimal("0.5"), 12_500) and abs(first[7] - 3.33) < 1e-4 and first[9] == Decimal("0.1") and first[11] == RULES.version
    # Events found under other rules are not mixed in.
    assert query_pulled_walls(exchange="BINANCE_USDM", symbol="BTCUSDT", start=T0, end=T0 + timedelta(minutes=10), limit=100, rules="0", ch=database) == []
    # The limit keeps the newest, still oldest first.
    assert [row[1] for row in query_pulled_walls(exchange="BINANCE_USDM", symbol="BTCUSDT", start=T0, end=T0 + timedelta(minutes=10), limit=1, ch=database)] == ["ask"]


def test_iceberg_candidates_store_their_evidence(database) -> None:
    U = 100_000_000
    candidate = IcebergCandidate(time_ms=int((T0 + timedelta(seconds=40)).timestamp() * 1000), start_ms=int(T0.timestamp() * 1000), side="ask",
                                 price_units=75_010 * U, traded_units=12 * U, hidden_units=9 * U, shown_max_units=U // 2, hidden_trades=6, trades=9, outcome="held")
    database.insert("iceberg_candidates", [candidate.row("BINANCE_USDM", "BTCUSDT")], column_names=ICEBERG_COLUMNS)
    [row] = database.query("SELECT event_time, start_time, side, price, traded, hidden, shown_max, hidden_trades, trades, outcome, rules FROM iceberg_candidates").result_rows
    assert row[0].replace(tzinfo=timezone.utc) == T0 + timedelta(seconds=40) and row[1].replace(tzinfo=timezone.utc) == T0
    assert row[2:] == ("ask", Decimal("75010"), Decimal("12"), Decimal("9"), Decimal("0.5"), 6, 9, "held", "c1")
