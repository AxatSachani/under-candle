"""Import Binance USD-M aggregate trades from the public daily archives (data.binance.vision).

Run inside the backend container (it needs ClickHouse and internet access):

    python -m app.archive_import --days 30

Each day's zip is checked against its published SHA-256 checksum, and every CSV row goes
through the same parser as live and REST trades, so imported rows have the same form (the
raw payload is the REST shape plus "src": "archive"). The import is idempotent: in every
batch, IDs that are already stored (live feed, REST backfill or an earlier import) are
skipped, and where they overlap the archive row must equal the stored one. Stored rows are
never changed. Imported trades go straight to ClickHouse: they are not published live and
alert rules never see them. The archives hold trades only, so imported periods have no
order books (no heatmap, ladder or depth).
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import logging
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Iterator

from .markets import DEFAULT_EXCHANGE, DEFAULT_SYMBOL, MARKETS, Market, market_for
from .models import Trade
from .providers.binance import parse_agg_trade
from .storage import TRADE_COLUMNS, new_clickhouse_client

logger = logging.getLogger("binance.archive")

ARCHIVE_ROOT = "https://data.binance.vision/data/futures/um"
DAILY_URL = ARCHIVE_ROOT + "/daily/aggTrades/{symbol}/{symbol}-aggTrades-{day}.zip"
# A few days are never published as daily files; the monthly file still contains them.
MONTHLY_URL = ARCHIVE_ROOT + "/monthly/aggTrades/{symbol}/{symbol}-aggTrades-{month}.zip"
HEADER = ["agg_trade_id", "price", "quantity", "first_trade_id", "last_trade_id", "transact_time", "is_buyer_maker"]
BATCH_ROWS = 100_000
DOWNLOAD_ATTEMPTS = 4
MAX_REPORTED_MISMATCHES = 5


class ArchiveError(Exception):
    """The archive is missing, corrupt or not in the expected format."""


@dataclass
class DayReport:
    day: date
    source: str = "daily"
    rows: int = 0
    first_id: int | None = None
    last_id: int | None = None
    # IDs absent from the archive file itself (jumps between consecutive rows).
    archive_missing_ids: int = 0
    inserted: int = 0
    already_stored: int = 0
    mismatches: int = 0
    mismatch_examples: list[str] = field(default_factory=list)


def daily_url(symbol: str, day: date) -> str:
    return DAILY_URL.format(symbol=symbol, day=day.isoformat())


def monthly_url(symbol: str, day: date) -> str:
    return MONTHLY_URL.format(symbol=symbol, month=day.strftime("%Y-%m"))


def _open(url: str, timeout: float = 60):
    return urllib.request.urlopen(url, timeout=timeout)


def download(url: str, directory: Path) -> Path | None:
    """The zip at `url`, streamed to disk and verified against its .CHECKSUM, or None if it
    is not published."""
    path = directory / url.rsplit("/", 1)[1]
    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        try:
            with _open(url + ".CHECKSUM") as response:
                expected = response.read().decode().split()[0].lower()
            digest = hashlib.sha256()
            with _open(url, timeout=300) as response, path.open("wb") as output:
                while chunk := response.read(1 << 20):
                    digest.update(chunk)
                    output.write(chunk)
            break
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return None
            error: Exception = exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            error = exc
        logger.warning("Download of %s failed (attempt %d): %s", url, attempt, error)
        if attempt == DOWNLOAD_ATTEMPTS:
            raise ArchiveError(f"could not download {url}: {error}") from error
        time.sleep(5 * attempt)
    if digest.hexdigest() != expected:
        path.unlink()
        raise ArchiveError(f"checksum mismatch for {url}: expected {expected}, got {digest.hexdigest()}")
    return path


def _flag(value: str) -> bool:
    lowered = value.strip().lower()
    if lowered not in ("true", "false"):
        raise ValueError(f"is_buyer_maker must be true or false, got {value!r}")
    return lowered == "true"


def read_archive(path: Path, market: Market, received_at: datetime, day: date | None = None) -> Iterator[tuple[int, Trade]]:
    """(aggregate ID, Trade) for every row of an aggTrades zip, in file order; with `day`,
    only the trades on that UTC day (used to cut one day out of a monthly file)."""
    if day is not None:
        first_ms = int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp() * 1000)
        end_ms = first_ms + 86_400_000
    with zipfile.ZipFile(path) as archive:
        members = [name for name in archive.namelist() if name.endswith(".csv")]
        if len(members) != 1:
            raise ArchiveError(f"{path.name}: expected one CSV, found {members}")
        with archive.open(members[0]) as raw:
            reader = csv.reader(io.TextIOWrapper(raw, encoding="ascii", newline=""))
            for number, row in enumerate(reader, start=1):
                # Older archives have no header row.
                if number == 1 and row == HEADER:
                    continue
                if len(row) != len(HEADER):
                    raise ArchiveError(f"{path.name} line {number}: expected {len(HEADER)} fields, got {row!r}")
                if day is not None and not first_ms <= int(row[5]) < end_ms:
                    continue
                try:
                    item = {
                        "a": int(row[0]), "p": row[1], "q": row[2], "f": int(row[3]), "l": int(row[4]),
                        "T": int(row[5]), "m": _flag(row[6]), "src": "archive",
                    }
                    yield parse_agg_trade(item, market, received_at)
                except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
                    raise ArchiveError(f"{path.name} line {number}: {exc}") from exc


def epoch_ms(trade: Trade) -> int:
    # round(), not int(): the float product can land just below the whole millisecond.
    return round(trade.event_time.timestamp() * 1000)


def stored_trades(client, market: Market, batch: list[tuple[int, Trade]]) -> dict[int, tuple[Decimal, Decimal, int, bool]]:
    """Trades already stored with IDs in the batch's range: id -> (price, quantity, time ms, buyer_is_maker)."""
    ids = [trade_id for trade_id, _ in batch]
    times = [epoch_ms(trade) for _, trade in batch]
    rows = client.query(
        """
        SELECT agg_trade_id, price, quantity, toUnixTimestamp64Milli(event_time), buyer_is_maker FROM trades
        WHERE exchange = {exchange:String} AND symbol = {symbol:String}
          AND event_time >= fromUnixTimestamp64Milli({first_ms:Int64}, 'UTC')
          AND event_time <= fromUnixTimestamp64Milli({last_ms:Int64}, 'UTC')
          AND agg_trade_id BETWEEN {low:UInt64} AND {high:UInt64}
        """,
        parameters={
            "exchange": market.exchange, "symbol": market.symbol,
            "first_ms": min(times), "last_ms": max(times), "low": min(ids), "high": max(ids),
        },
    ).result_rows
    return {int(trade_id): (Decimal(price), Decimal(quantity), int(ms), bool(maker)) for trade_id, price, quantity, ms, maker in rows}


def import_batch(client, market: Market, batch: list[tuple[int, Trade]], report: DayReport) -> None:
    """Insert the batch's trades that are not stored yet; compare the ones that are."""
    existing = stored_trades(client, market, batch)
    rows = []
    for trade_id, trade in batch:
        stored = existing.get(trade_id)
        if stored is None:
            rows.append([
                trade.event_time, trade.received_at, trade.exchange, trade.symbol,
                trade.price, trade.quantity, trade.quote_quantity,
                trade.aggressor_side, int(trade.buyer_is_maker), trade.raw_payload,
            ])
            continue
        report.already_stored += 1
        archived = (trade.price, trade.quantity, epoch_ms(trade), trade.buyer_is_maker)
        if archived != stored:
            report.mismatches += 1
            if len(report.mismatch_examples) < MAX_REPORTED_MISMATCHES:
                report.mismatch_examples.append(f"id {trade_id}: archive {archived} vs stored {stored}")
    if rows:
        client.insert("trades", rows, column_names=TRADE_COLUMNS)
        report.inserted += len(rows)


def import_day(client, market: Market, path: Path, day: date, *, monthly: bool = False) -> DayReport:
    report = DayReport(day, source="monthly" if monthly else "daily")
    received_at = datetime.now(timezone.utc)
    batch: list[tuple[int, Trade]] = []
    for trade_id, trade in read_archive(path, market, received_at, day if monthly else None):
        if report.last_id is not None:
            if trade_id <= report.last_id:
                raise ArchiveError(f"{path.name}: ID {trade_id} after {report.last_id} (not ascending)")
            report.archive_missing_ids += trade_id - report.last_id - 1
        if report.first_id is None:
            report.first_id = trade_id
        report.last_id = trade_id
        report.rows += 1
        batch.append((trade_id, trade))
        if len(batch) >= BATCH_ROWS:
            import_batch(client, market, batch, report)
            batch = []
    if batch:
        import_batch(client, market, batch, report)
    return report


def run(days: int, end: date, market: Market) -> int:
    """Import `days` days ending with `end` (oldest first). Returns a process exit code."""
    client = new_clickhouse_client()
    reports: list[DayReport] = []
    failed = False
    try:
        with tempfile.TemporaryDirectory(prefix="binance-archive-") as directory:
            monthly: dict[str, Path | None] = {}
            for offset in range(days - 1, -1, -1):
                day = end - timedelta(days=offset)
                path = download(daily_url(market.symbol, day), Path(directory))
                if path is not None:
                    report = import_day(client, market, path, day)
                    path.unlink()
                else:
                    month = day.strftime("%Y-%m")
                    if month not in monthly:
                        logger.info("%s: no daily archive; using the %s monthly archive", day, month)
                        monthly[month] = download(monthly_url(market.symbol, day), Path(directory))
                    if monthly[month] is None:
                        logger.warning("%s: neither a daily nor a monthly archive is published (yet); skipped", day)
                        continue
                    report = import_day(client, market, monthly[month], day, monthly=True)
                    if report.rows == 0:
                        logger.warning("%s: the %s monthly archive has no trades on this day", day, month)
                reports.append(report)
                logger.info(
                    "%s (%s): %d rows (IDs %s..%s), %d inserted, %d already stored, %d mismatched, %d IDs missing in archive",
                    day, report.source, report.rows, report.first_id, report.last_id, report.inserted, report.already_stored,
                    report.mismatches, report.archive_missing_ids,
                )
                for example in report.mismatch_examples:
                    logger.error("  mismatch %s", example)
    except ArchiveError as exc:
        logger.error("Import stopped: %s", exc)
        failed = True
    finally:
        client.close()
    for previous, following in zip(reports, reports[1:]):
        if previous.last_id is not None and following.first_id is not None and following.first_id != previous.last_id + 1:
            logger.warning("IDs %s..%s missing between %s and %s archives", previous.last_id + 1, following.first_id - 1, previous.day, following.day)
    mismatches = sum(report.mismatches for report in reports)
    logger.info(
        "Done: %d day(s), %d inserted, %d already stored, %d mismatched",
        len(reports), sum(report.inserted for report in reports), sum(report.already_stored for report in reports), mismatches,
    )
    return 1 if failed or mismatches else 0


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--days", type=int, default=7, help="number of days to import (default 7)")
    parser.add_argument(
        "--end", type=date.fromisoformat, default=None,
        help="last UTC day to import, YYYY-MM-DD (default: yesterday, the newest published archive)",
    )
    parser.add_argument("--symbol", default=DEFAULT_SYMBOL, help=f"which recorded market to import (default {DEFAULT_SYMBOL})")
    args = parser.parse_args(argv)
    if args.days < 1:
        parser.error("--days must be at least 1")
    market = market_for(DEFAULT_EXCHANGE, args.symbol)
    if market is None:
        parser.error(f"{args.symbol} is not a recorded market; one of {[market.symbol for market in MARKETS.values()]}")
    end = args.end or (datetime.now(timezone.utc).date() - timedelta(days=1))
    return run(args.days, end, market)


if __name__ == "__main__":
    sys.exit(main())
