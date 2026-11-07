import hashlib
import io
import zipfile
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path

import orjson
import pytest

from app import archive_import
from app.archive_import import ArchiveError, DayReport, import_batch, import_day, read_archive
from app.markets import Market
from app.providers.binance import parse_agg_trade

MARKET = Market(
    exchange="BINANCE_USDM", provider="BINANCE", label="Binance", symbol="BTCUSDT", price_tick=Decimal("0.1"),
    tick_source="test", depth_levels=20, book_interval_ms=500, trade_ids=True,
)
NOW = datetime(2026, 11, 7, tzinfo=timezone.utc)
HEADER = "agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker\n"


def archive(tmp_path: Path, lines: list[str], header: bool = True) -> Path:
    path = tmp_path / "BTCUSDT-aggTrades-2026-11-06.zip"
    with zipfile.ZipFile(path, "w") as zipped:
        zipped.writestr("BTCUSDT-aggTrades-2026-11-06.csv", (HEADER if header else "") + "".join(lines))
    return path


class FakeClient:
    """Answers the stored-trades lookup from a dict and records inserts."""

    def __init__(self, stored: dict | None = None) -> None:
        self.stored = stored or {}
        self.inserted: list[list] = []

    def query(self, sql, parameters):
        low, high = parameters["low"], parameters["high"]
        rows = [(trade_id, *values) for trade_id, values in self.stored.items() if low <= trade_id <= high]

        class Result:
            result_rows = rows

        return Result()

    def insert(self, table, rows, column_names):
        assert table == "trades" and column_names == archive_import.TRADE_COLUMNS
        self.inserted.extend(rows)


def test_rows_parse_exactly_like_rest_trades_with_or_without_header(tmp_path: Path) -> None:
    lines = ["3510171032,76050.0,0.001,8240861386,8240861386,1793923200001,true\n",
             "3510171033,76050.1,0.016,8240861387,8240861388,1793923200007,false\n"]
    for header in (True, False):
        parsed = list(read_archive(archive(tmp_path, lines, header), MARKET, NOW))
        rest = {"a": 3510171033, "p": "76050.1", "q": "0.016", "f": 8240861387, "l": 8240861388, "T": 1793923200007, "m": False}
        _, expected = parse_agg_trade(rest, MARKET, NOW)
        assert [trade_id for trade_id, _ in parsed] == [3510171032, 3510171033]
        trade = parsed[1][1]
        assert (trade.price, trade.quantity, trade.event_time, trade.aggressor_side) == (expected.price, expected.quantity, expected.event_time, "BUY")
        assert parsed[0][1].aggressor_side == "SELL"
        assert orjson.loads(trade.raw_payload) == {**rest, "src": "archive"}


@pytest.mark.parametrize("line", [
    "1,76050.0,0.001,1,1,1793923200001,yes\n",  # flag
    "1,76050.0,0.001,1,1,1793923200001\n",  # field count
    "1,-5,0.001,1,1,1793923200001,true\n",  # price
])
def test_bad_rows_stop_the_import(tmp_path: Path, line: str) -> None:
    with pytest.raises(ArchiveError):
        list(read_archive(archive(tmp_path, [line]), MARKET, NOW))


def test_stored_ids_are_skipped_compared_and_never_rewritten(tmp_path: Path) -> None:
    lines = [f"{100 + n},75000.{n},0.00{n + 1},{n},{n},{1793923200000 + n},{'true' if n % 2 else 'false'}\n" for n in range(5)]
    client = FakeClient({
        101: (Decimal("75000.1"), Decimal("0.002"), 1793923200001, True),  # identical
        103: (Decimal("75000.3"), Decimal("0.999"), 1793923200003, True),  # quantity differs
    })
    report = import_day(client, MARKET, archive(tmp_path, lines), date(2026, 11, 6))
    assert [orjson.loads(row[-1])["a"] for row in client.inserted] == [100, 102, 104]
    assert (report.rows, report.inserted, report.already_stored, report.mismatches) == (5, 3, 2, 1)
    assert "id 103" in report.mismatch_examples[0]
    assert (report.first_id, report.last_id, report.archive_missing_ids) == (100, 104, 0)


def test_id_jumps_in_the_archive_are_reported_and_disorder_is_rejected(tmp_path: Path) -> None:
    jump = ["10,1,1,1,1,1793923200000,true\n", "13,1,1,1,1,1793923200001,true\n"]
    report = import_day(FakeClient(), MARKET, archive(tmp_path, jump), date(2026, 11, 6))
    assert report.archive_missing_ids == 2
    with pytest.raises(ArchiveError):
        import_day(FakeClient(), MARKET, archive(tmp_path, list(reversed(jump))), date(2026, 11, 6))


def test_download_streams_verifies_checksum_and_returns_none_when_unpublished(tmp_path: Path, monkeypatch) -> None:
    payload = b"zip bytes" * 300_000  # several read chunks
    url = archive_import.daily_url("BTCUSDT", date(2026, 11, 6))

    def serve(checksum: bytes):
        return lambda requested, timeout=60: io.BytesIO(checksum + b"  x.zip" if requested.endswith(".CHECKSUM") else payload)

    monkeypatch.setattr(archive_import, "_open", serve(b"0" * 64))
    with pytest.raises(ArchiveError):
        archive_import.download(url, tmp_path)
    assert not list(tmp_path.iterdir()), "a corrupt download must not be left behind"
    monkeypatch.setattr(archive_import, "_open", serve(hashlib.sha256(payload).hexdigest().encode()))
    assert archive_import.download(url, tmp_path).read_bytes() == payload

    def missing(requested, timeout=60):
        raise archive_import.urllib.error.HTTPError(requested, 404, "Not Found", {}, None)

    monkeypatch.setattr(archive_import, "_open", missing)
    assert archive_import.download(url, tmp_path) is None


def test_one_day_is_cut_exactly_from_a_monthly_archive(tmp_path: Path) -> None:
    day_start = 1793923200000  # 2026-11-06T00:00:00Z
    lines = [f"{n},1,1,{n},{n},{ms},true\n" for n, ms in enumerate([day_start - 1, day_start, day_start + 86_399_999, day_start + 86_400_000], start=1)]
    report = import_day(FakeClient(), MARKET, archive(tmp_path, lines), date(2026, 11, 6), monthly=True)
    assert (report.source, report.first_id, report.last_id, report.rows) == ("monthly", 2, 3, 2)
    assert archive_import.monthly_url("BTCUSDT", date(2026, 10, 28)).endswith("/monthly/aggTrades/BTCUSDT/BTCUSDT-aggTrades-2026-10.zip")


def test_millisecond_comparison_survives_float_rounding() -> None:
    _, trade = parse_agg_trade({"a": 1, "p": "1", "q": "1", "T": 1793923200001, "m": True}, MARKET, NOW)
    assert archive_import.epoch_ms(trade) == 1793923200001
    report = DayReport(date(2026, 11, 6))
    import_batch(FakeClient({1: (Decimal("1"), Decimal("1"), 1793923200001, True)}), MARKET, [(1, trade)], report)
    assert (report.already_stored, report.mismatches) == (1, 0)
