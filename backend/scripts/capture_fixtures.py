"""Record a fixed window of real API responses for the frontend's screenshot tests.

Every request names its window (start/end), so the same command reproduces the same files.
Runs inside the compose network with the backend image and a throwaway session for the
load-test user (removed afterwards); refuses to run in production.

    python scripts/capture_fixtures.py --target http://api:8000 --end 2026-11-09T06:00:00Z --out /fixtures
"""

from __future__ import annotations

import argparse
import asyncio
import json
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path

import aiohttp
import asyncpg

from app.auth import COOKIE, hash_token
from app.config import settings

INTERVAL_SECONDS = {"5m": 300, "15m": 900}


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--target", default="http://api:8000")
    parser.add_argument("--end", required=True, help="end of the window, UTC, on a 15-minute boundary")
    parser.add_argument("--bars", type=int, default=40)
    parser.add_argument("--exchange", default="BINANCE_USDM")
    parser.add_argument("--symbol", default="BTCUSDT")
    parser.add_argument("--rows", default="10")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    if settings.production:
        raise SystemExit("refusing to run against a production configuration")
    end = datetime.fromisoformat(args.end.replace("Z", "+00:00"))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    pool = await asyncpg.create_pool(host=settings.postgres_host, port=settings.postgres_port, user=settings.postgres_user,
                                     password=settings.postgres_password, database=settings.postgres_db, min_size=1, max_size=1)
    user_id = await pool.fetchval(
        """INSERT INTO users (google_sub, email, name) VALUES ('loadtest:local', 'loadtest@localhost.test', 'Load test')
           ON CONFLICT (google_sub) DO UPDATE SET last_login_at = now() RETURNING id""")
    token = secrets.token_urlsafe(32)
    await pool.execute("INSERT INTO sessions (token_hash, user_id, expires_at, user_agent) VALUES ($1, $2, $3, 'fixtures')",
                       hash_token(token), user_id, datetime.now(timezone.utc) + timedelta(minutes=10))
    iso = lambda moment: moment.isoformat().replace("+00:00", "Z")  # noqa: E731
    market = f"exchange={args.exchange}&symbol={args.symbol}"
    window = lambda interval: f"start={iso(end - timedelta(seconds=INTERVAL_SECONDS[interval] * args.bars))}&end={iso(end)}"  # noqa: E731
    requests = {
        "markets": "/api/v1/markets",
        "footprint-5m": f"/api/v1/footprint?{market}&interval=5m&candles={args.bars}&aggregation={args.rows}&session_timezone=UTC&session_start_hour=0&sessions=true&{window('5m')}",
        "footprint-15m": f"/api/v1/footprint?{market}&interval=15m&candles={args.bars}&aggregation={args.rows}&session_timezone=UTC&session_start_hour=0&sessions=true&{window('15m')}",
        "heatmap-5m": f"/api/v1/heatmap?{market}&interval=5m&candles={args.bars}&aggregation={args.rows}&slices=10&{window('5m')}",
        "signals-5m": f"/api/v1/signals?{market}&interval=5m&candles={args.bars}&aggregation={args.rows}&{window('5m')}",
        "signals-15m": f"/api/v1/signals?{market}&interval=15m&candles={args.bars}&aggregation={args.rows}&{window('15m')}",
        "large-5m": f"/api/v1/trades/large?{market}&interval=5m&candles={args.bars}&min_quantity=10&{window('5m')}",
        "gaps-5m": f"/api/v1/feed/gaps?{market}&interval=5m&candles={args.bars}&{window('5m')}",
        "trades-recent": f"/api/v1/trades/recent?{market}&limit=300&end={iso(end)}",
        "orderbook": f"/api/v1/orderbook/latest?{market}&at={iso(end)}&rows={args.rows}&row_count=60",
    }
    try:
        async with aiohttp.ClientSession(cookies={COOKIE: token}) as http:
            for name, path in requests.items():
                async with http.get(args.target + path) as response:
                    response.raise_for_status()
                    body = await response.json()
                (out / f"{name}.json").write_text(json.dumps(body, separators=(",", ":")))
                print(f"{name}: {(out / f'{name}.json').stat().st_size / 1000:.0f} kB")
        (out / "window.json").write_text(json.dumps({"end": iso(end), "bars": args.bars, "symbol": args.symbol, "exchange": args.exchange, "rows": args.rows}))
    finally:
        await pool.execute("DELETE FROM users WHERE google_sub = 'loadtest:local'")
        await pool.close()


if __name__ == "__main__":
    asyncio.run(main())
