"""Cache of built footprint bars for whole, closed UTC days (Redis).

Month-long research rebuilds thousands of footprint bars; the bars of a day that is over
never change unless trades for that day are added later (an ID backfill or an archive
import). Each cached day therefore carries a validity token: that day's trade count and
volume from the per-minute rollups. A request recomputes a day whenever the token differs,
so the cache can never serve bars that disagree with the stored trades.

Bars are stored as integer arrays (prices and amounts in exact 1e-8 units, flags as bits),
which load several times faster than pickled Decimal objects. Entries are zlib-compressed,
signed with HMAC-SHA256 (CACHE_SIGNING_KEY, or a random
per-process key); an entry whose signature does not verify is ignored, so nothing written to
Redis by anyone else is ever unpickled. Entries expire after CACHE_DAYS; Redis may also
evict them under memory pressure, which only costs a recomputation.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import pickle
import zlib
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

import numpy as np
from redis.asyncio import Redis

from .config import settings
from .footprint import FootprintBar, PriceLevel

logger = logging.getLogger("orderflow.bar_cache")

CACHE_DAYS = 14
FORMAT = 2  # bump when the encoding or FootprintBar's layout changes
# A day is cacheable only once it ended at least this long ago (late trades settle).
SETTLE_SECONDS = 300

_key = settings.cache_signing_key.encode() if settings.cache_signing_key else os.urandom(32)
_redis: Redis | None = None
stats = {"hits": 0, "misses": 0, "stale": 0, "rejected": 0, "errors": 0}


def redis() -> Redis:
    global _redis
    if _redis is None:
        _redis = Redis.from_url(settings.redis_url, decode_responses=False)
    return _redis


def cache_key(*, exchange: str, symbol: str, seconds: int, units: int, parameters: tuple, day: date) -> str:
    fingerprint = hashlib.sha256(repr((FORMAT, exchange, symbol, seconds, units, parameters)).encode()).hexdigest()[:24]
    return f"bars:{fingerprint}:{day.isoformat()}"


_NONE = np.iinfo(np.int64).min  # encodes a missing POC/VAH/VAL
_FLAGS = ("buy_imbalance", "sell_imbalance", "buy_stacked", "sell_stacked", "is_poc")


def _units(value: Decimal) -> int:
    return int(value.scaleb(8))


def _amount(units: int) -> Decimal:
    # Exponent -8, exactly like Decimal(38, 8) values read from ClickHouse.
    return Decimal(int(units)).scaleb(-8)


def encode_day(bars: list[FootprintBar], stats: dict) -> tuple:
    """(bar array, level array, stats array) of exact integers for one day of bars."""
    bar_rows, level_rows = [], []
    for bar in bars:
        bar_rows.append((
            int(bar.start.timestamp()), len(bar.levels),
            _NONE if bar.poc_units is None else bar.poc_units, _NONE if bar.vah_units is None else bar.vah_units,
            _NONE if bar.val_units is None else bar.val_units, _units(bar.volume), _units(bar.delta),
        ))
        for level in bar.levels:
            flags = sum(1 << bit for bit, name in enumerate(_FLAGS) if getattr(level, name))
            level_rows.append((level.price_units, _units(level.bid), _units(level.ask), flags))
    stat_rows = [(int(start.timestamp()), _units(o), _units(h), _units(l), _units(c), trades) for start, (o, h, l, c, trades) in stats.items()]
    pack = lambda rows, width: np.array(rows, dtype=np.int64).reshape(-1, width).tobytes()
    return pack(bar_rows, 7), pack(level_rows, 4), pack(stat_rows, 6)


def decode_day(encoded: tuple) -> tuple[list[FootprintBar], dict]:
    bar_bytes, level_bytes, stat_bytes = encoded
    bar_rows = np.frombuffer(bar_bytes, dtype=np.int64).reshape(-1, 7).tolist()
    level_rows = np.frombuffer(level_bytes, dtype=np.int64).reshape(-1, 4).tolist()
    bars, position = [], 0
    for start, count, poc, vah, val, volume, delta in bar_rows:
        levels = tuple(
            PriceLevel(price, _amount(bid), _amount(ask), bool(flags & 1), bool(flags & 2), bool(flags & 4), bool(flags & 8), bool(flags & 16))
            for price, bid, ask, flags in level_rows[position:position + count]
        )
        position += count
        bars.append(FootprintBar(
            datetime.fromtimestamp(start, timezone.utc), levels,
            None if poc == _NONE else poc, None if vah == _NONE else vah, None if val == _NONE else val, _amount(volume), _amount(delta),
        ))
    stats = {
        datetime.fromtimestamp(start, timezone.utc): (_amount(o), _amount(h), _amount(l), _amount(c), int(trades))
        for start, o, h, l, c, trades in np.frombuffer(stat_bytes, dtype=np.int64).reshape(-1, 6).tolist()
    }
    return bars, stats


def seal(token: tuple, value: Any) -> bytes:
    payload = zlib.compress(pickle.dumps((token, value), protocol=pickle.HIGHEST_PROTOCOL), 1)
    return hmac.new(_key, payload, hashlib.sha256).digest() + payload


def unseal(blob: bytes | None, token: tuple) -> Any | None:
    """The cached value if the signature verifies and its token matches, else None."""
    if not blob or len(blob) < 33:
        return None
    signature, payload = blob[:32], blob[32:]
    if not hmac.compare_digest(signature, hmac.new(_key, payload, hashlib.sha256).digest()):
        stats["rejected"] += 1
        return None
    stored_token, value = pickle.loads(zlib.decompress(payload))
    if stored_token != token:
        stats["stale"] += 1
        return None
    return value


def closed_days(first_epoch: int, end_epoch: int, now: datetime | None = None) -> list[date]:
    """UTC days touching [first_epoch, end_epoch) that ended at least SETTLE_SECONDS ago."""
    now = now or datetime.now(timezone.utc)
    first = datetime.fromtimestamp(first_epoch, timezone.utc).date()
    last = datetime.fromtimestamp(end_epoch - 1, timezone.utc).date()
    days = []
    day = first
    while day <= last:
        day_end = datetime(day.year, day.month, day.day, tzinfo=timezone.utc) + timedelta(days=1)
        if (now - day_end).total_seconds() >= SETTLE_SECONDS:
            days.append(day)
        day += timedelta(days=1)
    return days


def day_tokens(client: Any, *, exchange: str, symbol: str, days: list[date]) -> dict[date, tuple[int, Decimal]]:
    """(trades, volume) per UTC day from the per-minute rollups."""
    if not days:
        return {}
    start = datetime(days[0].year, days[0].month, days[0].day, tzinfo=timezone.utc)
    end = datetime(days[-1].year, days[-1].month, days[-1].day, tzinfo=timezone.utc) + timedelta(days=1)
    rows = client.query(
        """
        SELECT toDate(minute) AS day, sum(bid_trades + ask_trades), sum(bid_qty + ask_qty) FROM footprint_1m
        WHERE exchange = {exchange:String} AND symbol = {symbol:String}
          AND minute >= {start:DateTime64(3, 'UTC')} AND minute < {end:DateTime64(3, 'UTC')}
        GROUP BY day
        """,
        parameters={"exchange": exchange, "symbol": symbol, "start": start, "end": end},
    ).result_rows
    tokens = {day: (0, Decimal(0)) for day in days}
    tokens.update({day: (int(count), Decimal(str(volume))) for day, count, volume in rows if day in tokens})
    return tokens


async def get_many(keys: list[str], tokens: list[tuple]) -> list[Any | None]:
    try:
        blobs = await redis().mget(keys) if keys else []
    except Exception:
        stats["errors"] += 1
        logger.exception("Bar cache read failed; computing instead")
        return [None] * len(keys)
    values = []
    for blob, token in zip(blobs, tokens):
        try:
            value = unseal(blob, token)
        except Exception:
            stats["rejected"] += 1
            value = None
        stats["hits" if value is not None else "misses"] += 1
        values.append(value)
    return values


async def put(key: str, token: tuple, value: Any) -> None:
    try:
        await redis().set(key, seal(token, value), ex=CACHE_DAYS * 86_400)
    except Exception:
        stats["errors"] += 1
        logger.exception("Bar cache write failed")
