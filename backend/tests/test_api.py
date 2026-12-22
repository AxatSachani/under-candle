import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from types import SimpleNamespace

from fastapi import HTTPException

import app.api as api
from app.api import parse_aggregation, resolve_range


def test_all_tick_multiple_aggregations_are_accepted() -> None:
    for value in ("0.10", "0.20", "0.50", "1.00", "2.00", "5.00", "10.00", "25.00"):
        assert parse_aggregation(value) > 0


@pytest.mark.parametrize("value", ["3", "0.25", "0.05"])
def test_unsupported_aggregation_returns_validation_error(value: str) -> None:
    # 0.25 and 0.05 are not whole multiples of the 0.1 tick.
    with pytest.raises(HTTPException) as raised:
        parse_aggregation(value)
    assert raised.value.status_code == 422
    assert "0.25" not in raised.value.detail["allowed"]


def test_market_status_publishes_the_same_row_sizes_the_api_accepts() -> None:
    status = asyncio.run(api.market_status(SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace())), exchange="BINANCE_USDM", symbol="BTCUSDT"))
    assert status["display_aggregations"] == ["0.1", "0.2", "0.5", "1", "2", "5", "10", "25"]
    assert status["display_aggregation_default"] == "1"
    for value in status["display_aggregations"]:
        parse_aggregation(value)


def test_historical_range_includes_last_partial_bucket_and_uses_exclusive_end() -> None:
    start = datetime(2026, 1, 1, 0, 1, tzinfo=timezone.utc)
    end = datetime(2026, 1, 1, 0, 11, tzinfo=timezone.utc)
    first, exclusive_end = resolve_range(interval_seconds=300, candles=24, start=start, end=end)
    assert first == int(datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp())
    assert exclusive_end == int(end.timestamp())


def test_range_requires_both_boundaries() -> None:
    with pytest.raises(HTTPException) as raised:
        resolve_range(
            interval_seconds=60,
            candles=24,
            start=datetime(2026, 1, 1, tzinfo=timezone.utc),
            end=None,
        )
    assert raised.value.status_code == 422


def test_footprint_response_serializes_decimals_and_calculation_flags(monkeypatch) -> None:
    async def run() -> None:
        monkeypatch.setattr(
            api,
            "query_aggregated_rows",
            lambda **_: [
                (datetime(2026, 1, 1, tzinfo=timezone.utc), 10_000_000_000, Decimal("3"), Decimal("1")),
                (datetime(2026, 1, 1, tzinfo=timezone.utc), 10_100_000_000, Decimal("3"), Decimal("9")),
            ],
        )
        monkeypatch.setattr(
            api,
            "query_bar_stats",
            lambda **_: {
                datetime(2026, 1, 1, tzinfo=timezone.utc): (
                    Decimal("100.5"), Decimal("101.9"), Decimal("100.1"), Decimal("101.2"), 4
                )
            },
        )
        monkeypatch.setattr(api, "query_bar_moments", lambda **_: {datetime(2026, 1, 1, tzinfo=timezone.utc): (16.0, 16.0 * 100.75, 16.0 * 100.75 ** 2)})
        monkeypatch.setattr(api, "query_moments", lambda **_: (0.0, 0.0, 0.0))
        profile_calls = []

        def fake_profile(**kwargs):
            profile_calls.append(kwargs)
            return [
                api.PriceLevel(10_000_000_000, Decimal("5"), Decimal("1")),
                api.PriceLevel(10_100_000_000, Decimal("3"), Decimal("20")),
            ]

        monkeypatch.setattr(api, "query_price_profile", fake_profile)
        delta_calls = []

        def fake_delta(**kwargs):
            delta_calls.append(kwargs)
            return Decimal("-2.5")

        monkeypatch.setattr(api, "query_delta", fake_delta)
        # The raw-trade path. Unmocked, this asks ClickHouse whether rollups are ready, so the test
        # only passed where a local ClickHouse happened to be running.
        monkeypatch.setattr(api, "trade_rollups_ready", lambda: False)
        result = await api.footprint(
            symbol="BTCUSDT",
            exchange="BINANCE_USDM",
            interval="1m",
            candles=1,
            aggregation="1.00",
            start=datetime(2026, 1, 1, tzinfo=timezone.utc),
            end=datetime(2026, 1, 1, 0, 1, tzinfo=timezone.utc),
            imbalance_ratio="3",
            stacked_minimum=2,
            value_area_percent="0.70",
            session_timezone="UTC",
            session_start_hour=0,
            include_sessions=True,
        )
        assert result["raw_prices_preserved"] is True
        assert result["bars"][0]["rows"][0]["price"] == "100"
        assert result["bars"][0]["rows"][1]["buy_imbalance"] is True
        # Session profile comes from the full-session query, not just the loaded bar.
        profile = result["session_profiles"][0]
        assert profile["poc"] == "101"
        assert profile["volume"] == "29"
        assert profile["covered_end"] == "2026-01-01T00:01:00+00:00"
        assert profile["complete"] is False
        assert profile_calls[0]["start"] == datetime(2026, 1, 1, tzinfo=timezone.utc)
        # Session CVD = delta from session start to the first bar (-2.5) + the bar's delta (10 - 6).
        assert delta_calls[0]["start"] == datetime(2026, 1, 1, tzinfo=timezone.utc)
        assert result["bars"][0]["session_cvd"] == "1.5"
        assert (result["bars"][0]["vwap"], result["bars"][0]["vwap_sd"]) == ("100.75", "0.00")
        assert result["bars"][0]["session_start"] == "2026-01-01T00:00:00+00:00"
        bar = result["bars"][0]
        assert (bar["open"], bar["high"], bar["low"], bar["close"], bar["trades"]) == (
            "100.5", "101.9", "100.1", "101.2", 4
        )

    asyncio.run(run())


def test_heatmap_averages_resting_quantity_over_snapshots_in_each_slice(monkeypatch) -> None:
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    second_slice = datetime(2026, 1, 1, 0, 0, 30, tzinfo=timezone.utc)

    def fake_heatmap(**kwargs):
        assert kwargs["slice_seconds"] == 30
        # Means are computed in ClickHouse; the endpoint maps slices to indexes and rows to prices.
        # Full-depth book recorded only for the second slice; the first falls back to top levels.
        if kwargs["tables"] == api.FULL_DEPTH:
            return {second_slice: 2}, [(second_slice, 10_100_000_000, "0", "1.5")]
        counts = {start: 4, second_slice: 2}
        cells = [(start, 10_000_000_000, "1.5", "0.25"), (second_slice, 10_100_000_000, "0", "0.5")]
        return counts, cells

    monkeypatch.setattr(api, "query_heatmap", fake_heatmap)
    price_calls = []

    def fake_prices(**kwargs):
        price_calls.append(kwargs)
        return {second_slice: (Decimal("100.5"), Decimal("101.20"), Decimal("100.1"), Decimal("101"), 7)}

    monkeypatch.setattr(api, "query_bar_stats", fake_prices)
    result = asyncio.run(
        api.heatmap(
            symbol="BTCUSDT", exchange="BINANCE_USDM", interval="1m", candles=1, aggregation="1.00", slices=2,
            start=start, end=datetime(2026, 1, 1, 0, 1, tzinfo=timezone.utc),
        )
    )
    assert [item["snapshots"] for item in result["slices"]] == [4, 2]
    assert [item["full"] for item in result["slices"]] == [False, True]
    assert result["sources"] == {"top_levels": 1, "full_depth": 1}
    assert result["cells"] == [[0, "100", "1.5", "0.25"], [1, "101", "0", "1.5"]]
    # The price path is per slice too: [slice index, open, high, low, close].
    assert price_calls[0]["seconds"] == 30
    assert result["prices"] == [[1, "100.5", "101.2", "100.1", "101"]]


def test_bar_stats_shorter_than_a_minute_read_only_raw_trades(monkeypatch) -> None:
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    end = datetime(2026, 1, 1, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(api, "trade_rollups_ready", lambda: True)
    seen = []

    class FakeClient:
        def query(self, sql, parameters):
            seen.append(parameters)
            return SimpleNamespace(result_rows=[])

        def close(self):
            pass

    monkeypatch.setattr(api, "client", FakeClient)
    api.query_bar_stats(exchange="BINANCE_USDM", symbol="BTCUSDT", seconds=10, start=start, end=end)
    api.query_bar_stats(exchange="BINANCE_USDM", symbol="BTCUSDT", seconds=60, start=start, end=end)
    # 10 s buckets: no rollup minutes (m0 = m1 = end); 60 s buckets use the rollups.
    assert (seen[0]["m0"], seen[0]["m1"]) == (end, end)
    assert (seen[1]["m0"], seen[1]["m1"]) == (start, end)


def test_heatmap_slices_must_divide_the_interval() -> None:
    with pytest.raises(HTTPException) as raised:
        asyncio.run(api.heatmap(symbol="BTCUSDT", exchange="BINANCE_USDM", interval="1m", candles=1, aggregation="1.00", slices=7, start=None, end=None))
    assert raised.value.status_code == 422


def test_latest_orderbook_prefers_in_memory_snapshot_and_404s_when_none(monkeypatch) -> None:
    from app.models import OrderBookSnapshot

    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    snapshot = OrderBookSnapshot(
        event_time=now, received_at=now, exchange="BINANCE_USDM", symbol="BTCUSDT",
        bids=((Decimal("100.1"), Decimal("2")),), asks=((Decimal("100.2"), Decimal("3")),), raw_payload="{}",
    )
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(storage=SimpleNamespace(latest_books={("BINANCE_USDM", "BTCUSDT"): snapshot}))))
    result = asyncio.run(api.latest_orderbook(request, symbol="BTCUSDT", exchange="BINANCE_USDM", at=None, rows=None, row_count=60))
    assert result["book"]["bids"] == [["100.1", "2"]]

    monkeypatch.setattr(api, "query_latest_book", lambda **_: None)
    empty = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(storage=SimpleNamespace(latest_books={}))))
    with pytest.raises(HTTPException) as raised:
        asyncio.run(api.latest_orderbook(empty, symbol="BTCUSDT", exchange="BINANCE_USDM", at=None, rows=None, row_count=60))
    assert raised.value.status_code == 404


@pytest.mark.parametrize("value", ["0", "-1", "abc", "NaN"])
def test_large_orders_rejects_invalid_thresholds(value: str) -> None:
    with pytest.raises(HTTPException) as raised:
        asyncio.run(api.large_orders(symbol="BTCUSDT", exchange="BINANCE_USDM", interval="5m", candles=2, start=None, end=None, min_quantity=value, limit=10))
    assert raised.value.status_code == 422


def test_feed_gaps_reports_coverage_durations_and_trade_completeness(monkeypatch) -> None:
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    at = lambda minute, second, micro=0: datetime(2026, 1, 1, 0, minute, second, micro, tzinfo=timezone.utc)
    monkeypatch.setattr(api, "query_feed_gaps", lambda **_: (start, [(at(0, 5), at(1, 5, 500_000)), (at(1, 20), at(1, 40))]))
    # One trade-ID jump inside the second book silence only.
    monkeypatch.setattr(api, "query_trade_id_gaps", lambda **_: ([(at(1, 25), at(1, 30), 7)], 0))
    result = asyncio.run(
        api.feed_gaps(symbol="BTCUSDT", exchange="BINANCE_USDM", interval="1m", candles=2, start=start, end=at(2, 0), min_gap_seconds=10)
    )
    assert result["coverage_start"] == "2026-01-01T00:00:00+00:00"
    assert result["gaps"] == [
        {"start": "2026-01-01T00:00:05+00:00", "end": "2026-01-01T00:01:05.500000+00:00", "seconds": 60.5, "trades_complete": True},
        {"start": "2026-01-01T00:01:20+00:00", "end": "2026-01-01T00:01:40+00:00", "seconds": 20.0, "trades_complete": False},
    ]
    assert result["trade_ids"] is True
    assert result["trade_gaps"] == [{"start": "2026-01-01T00:01:25+00:00", "end": "2026-01-01T00:01:30+00:00", "missing_ids": 7}]
    assert result["duplicate_trade_ids"] == 0


def test_heatmap_uses_rollup_only_for_ten_second_aligned_requests(monkeypatch) -> None:
    calls = []
    monkeypatch.setattr(api, "query_heatmap_rollup", lambda **kwargs: calls.append("rollup") or ({}, []))
    monkeypatch.setattr(api, "query_heatmap_raw", lambda **kwargs: calls.append("raw") or ({}, []))
    aligned = {"exchange": "BINANCE_USDM", "symbol": "BTCUSDT", "aggregation_units": 1, "start": datetime(2026, 1, 1, tzinfo=timezone.utc), "end": datetime(2026, 1, 1, 0, 5, tzinfo=timezone.utc)}
    api.query_heatmap(slice_seconds=30, **aligned)
    api.query_heatmap(slice_seconds=15, **aligned)
    api.query_heatmap(slice_seconds=30, **{**aligned, "start": datetime(2026, 1, 1, 0, 0, 5, tzinfo=timezone.utc)})
    assert calls == ["rollup", "raw", "raw"]


def test_id_blocks_are_stitched_into_exact_gaps_holes_and_duplicates() -> None:
    at = lambda second: datetime(2026, 1, 1, 0, 0, second, tzinfo=timezone.utc)
    blocks = [
        (100, 199, 100, 100, at(0), at(1)),  # complete
        (200, 299, 101, 100, at(2), at(3)),  # complete, one duplicate row
        (305, 399, 90, 90, at(5), at(6)),  # starts 5 IDs late, 5 missing inside
        (400, 499, 100, 100, at(7), at(8)),
    ]
    between, holed, duplicates = api.stitch_id_blocks(blocks)
    assert between == [(at(3), at(5), 5)]
    assert holed == [(305, 399)]
    assert duplicates == 1
    assert api.stitch_id_blocks([]) == ([], [], 0)


def test_session_vwap_and_deviation_accumulate_per_session() -> None:
    from types import SimpleNamespace as Bar

    s1, s2 = datetime(2026, 1, 1, tzinfo=timezone.utc), datetime(2026, 1, 2, tzinfo=timezone.utc)
    bars = [Bar(start=s1 + timedelta(hours=1)), Bar(start=s1 + timedelta(hours=2)), Bar(start=s2), Bar(start=s2 + timedelta(hours=1))]
    # 1 BTC at 100 then 1 BTC at 110; next session 2 BTC at 50; an empty bar keeps the VWAP.
    moments = {bars[0].start: (1.0, 100.0, 10_000.0), bars[1].start: (1.0, 110.0, 12_100.0), bars[2].start: (2.0, 100.0, 5_000.0)}
    result = api.session_vwaps(bars, [s1, s1, s2, s2], moments, {s1: (0.0, 0.0, 0.0)})
    assert result == [("100.00", "0.00"), ("105.00", "5.00"), ("50.00", "0.00"), ("50.00", "0.00")]
    # Volume traded in the session before the first loaded bar anchors the VWAP.
    assert api.session_vwaps(bars[:1], [s1], moments, {s1: (1.0, 120.0, 14_400.0)}) == [("110.00", "10.00")]


def test_server_time_is_the_wall_clock_in_milliseconds() -> None:
    import time

    before = time.time_ns() // 1_000_000
    served = asyncio.run(api.server_time())["server_ms"]
    after = time.time_ns() // 1_000_000
    assert isinstance(served, int) and before <= served <= after


def test_market_socket_channels_and_the_trades_only_stream_for_a_second_chart() -> None:
    full = api.market_channels("BINANCE_USDM", "BTCUSDT", "user-1", book_rows="10")
    assert full == ["trades:BINANCE_USDM:BTCUSDT", "data:BINANCE_USDM:BTCUSDT", "liq:BINANCE_USDM:BTCUSDT", "deriv:BINANCE_USDM:BTCUSDT",
                    "pull:BINANCE_USDM:BTCUSDT", "book:BINANCE_USDM:BTCUSDT", "alerts:user-1", "book:BINANCE_USDM:BTCUSDT:10"]
    # A row size the market does not offer just leaves the grouped book out.
    assert api.market_channels("BINANCE_USDM", "BTCUSDT", "user-1", book_rows="0.0001") == full[:7]
    # A second chart gets the trades alone: no book stream, and no second copy of the user's alerts.
    assert api.market_channels("BINANCE_USDM", "BTCUSDT", "user-1", book_rows="10", trades_only=True) == ["trades:BINANCE_USDM:BTCUSDT", "data:BINANCE_USDM:BTCUSDT", "liq:BINANCE_USDM:BTCUSDT"]


def test_reads_go_through_the_limited_clickhouse_user_when_configured(monkeypatch) -> None:
    created = []
    monkeypatch.setattr(api.clickhouse_connect, "get_client", lambda **kwargs: created.append(kwargs) or SimpleNamespace(close=lambda: None))
    monkeypatch.setattr(api, "_shared_client", None)
    monkeypatch.setattr(api.settings, "clickhouse_read_user", "api_reader")
    monkeypatch.setattr(api.settings, "clickhouse_read_password", "read-secret")
    api.client()
    assert created[-1]["username"] == "api_reader" and created[-1]["password"] == "read-secret"
    monkeypatch.setattr(api, "_shared_client", None)
    monkeypatch.setattr(api.settings, "clickhouse_read_user", "")
    api.client()
    assert created[-1]["username"] == api.settings.clickhouse_user
    monkeypatch.setattr(api, "_shared_client", None)


def test_production_needs_a_password_for_the_read_user() -> None:
    from app.config import Settings

    base = dict(environment="production", public_url="https://example.com", google_client_id="id", google_client_secret="secret",
                postgres_password="a-strong-password", clickhouse_password="ch-secret", _env_file=None)
    Settings(**base)  # no read user: fine
    with pytest.raises(ValueError, match="CLICKHOUSE_READ_PASSWORD"):
        Settings(**base, clickhouse_read_user="api_reader")
    Settings(**base, clickhouse_read_user="api_reader", clickhouse_read_password="read-secret")
