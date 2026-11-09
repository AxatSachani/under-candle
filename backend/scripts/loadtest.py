"""Load test: simulated terminals against one API process, with server-side measurements.

Each simulated user opens the live WebSocket like the terminal does and, unless --profile is
"sockets", makes the HTTP requests a terminal makes, on that terminal version's own schedule:

  old  the terminal before the speed work: every 2 s the newest 2 candles, the heatmap, signals
       and big trades; every 60 s the whole window (footprint, heatmap, signals, big trades, gaps).
  new  the current terminal (footprint view): the forming candle comes from the stream; the live
       snapshot every 30 s, signals and big trades every 10 s, the whole window every 60 s.

Measured here:
- HTTP: per-endpoint latency, errors and why.
- Sockets: messages, trades, duplicates, and two delays per trade:
    server delay    from the moment the trade reached Redis (a reference subscriber in the same
                    process sees it) to the moment the socket delivered it: what the API adds;
    exchange delay  from the trade's Binance time to delivery (includes Binance → server, which
                    swings with market activity, so it is reported but not used to compare).
- The target's ClickHouse work (queries, time, bytes read), attributed by the target's IP.
- Redis connections added.
- The generator's own event-loop lag: if it is high, the generator (not the server) was the
  bottleneck and the delays are not trustworthy. Users are spread over worker processes, and
  only the first --probes users decode every message (delays, duplicates); the others count
  frames and trades without parsing, so a thousand users do not overload the generator.
Several targets (comma-separated --target) get the users round-robin, like the gateway does;
--stream-target sends the live sockets to separate servers (the stream role) instead.
CPU and memory of the target container are sampled outside (scripts/loadtest.sh).

Runs inside the compose network with the backend image (it uses the app's settings and creates a
throwaway session for a load-test user, removed afterwards). Refuses to run in production.

    python scripts/loadtest.py --target http://loadtest-target:8000 --users 100 --duration 60 --profile new
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import multiprocessing
import secrets
import socket
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

import aiohttp
import asyncpg
import clickhouse_connect
import redis.asyncio as aioredis

from app.auth import COOKIE, hash_token
from app.config import settings

LOADTEST_SUB = "loadtest:local"
LOADTEST_EMAIL = "loadtest@localhost.test"
# Sockets per generator process: low enough that parsing frames never makes the generator late.
USERS_PER_WORKER = 40
LAG_PROBE_SECONDS = 0.1


def percentile(values: list[float], share: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(share * len(ordered)))]


def new_results() -> dict:
    return {
        "latency": defaultdict(list), "errors": defaultdict(int), "failures": defaultdict(int), "bytes": defaultdict(int),
        "sockets_open": 0, "socket_failures": 0, "socket_closes": 0, "messages": 0, "frames": 0, "trades": 0, "duplicates": 0,
        "server_delay": [], "exchange_delay": [], "unmatched": 0, "per_socket_trades": [], "generator_lag": [],
    }


def schedule(profile: str) -> list[tuple[float, list[str]]]:
    """(period in seconds, request kinds) for a terminal version; each list runs together."""
    if profile == "old":
        return [(2, ["footprint_recent", "heatmap_recent", "signals_recent", "large_recent"]), (60, ["footprint_full", "heatmap_full", "signals_full", "large_full", "gaps"])]
    if profile == "new":
        return [(30, ["live"]), (10, ["signals_recent", "large_recent"]), (60, ["footprint_full", "signals_full", "large_full", "gaps", "live"])]
    return []


def request_url(kind: str, args: argparse.Namespace) -> str:
    market = f"exchange={args.exchange}&symbol={args.symbol}&interval={args.interval}"
    recent, full = f"{market}&candles=2", f"{market}&candles={args.bars}"
    sessions = "&session_timezone=UTC&session_start_hour=0"
    return {
        "footprint_recent": f"/api/v1/footprint?{recent}&aggregation={args.rows}{sessions}&sessions=false",
        "footprint_full": f"/api/v1/footprint?{full}&aggregation={args.rows}{sessions}&sessions=true",
        "heatmap_recent": f"/api/v1/heatmap?{recent}&aggregation={args.rows}&slices=10",
        "heatmap_full": f"/api/v1/heatmap?{full}&aggregation={args.rows}&slices=10",
        "signals_recent": f"/api/v1/signals?{recent}&aggregation={args.rows}",
        "signals_full": f"/api/v1/signals?{full}&aggregation={args.rows}",
        "large_recent": f"/api/v1/trades/large?{recent}&min_quantity={args.big}",
        "large_full": f"/api/v1/trades/large?{full}&min_quantity={args.big}",
        "gaps": f"/api/v1/feed/gaps?{full}",
        "live": f"/api/v1/footprint/live?exchange={args.exchange}&symbol={args.symbol}&interval={args.interval}&aggregation={args.rows}{sessions}",
    }[kind]


async def run_socket(http: aiohttp.ClientSession, args: argparse.Namespace, target: str, probe: bool, results: dict, reference: dict[int, float], stop: asyncio.Event) -> None:
    url = f"{target.replace('http', 'ws', 1)}/ws/market?symbol={args.symbol}&exchange={args.exchange}&book_rows={args.rows}"
    seen: set = set()
    received = 0

    def take(item: dict, now: float) -> None:
        nonlocal received
        if "aggressor_side" not in item:
            return
        received += 1
        results["trades"] += 1
        key = item.get("id") or (item.get("event_time"), item.get("price"), item.get("quantity"), item.get("aggressor_side"))
        if key in seen:
            results["duplicates"] += 1
        seen.add(key)
        arrived = reference.get(item.get("id"))
        if arrived is None:
            # Delivered in the same instant the reference saw it (handled first in this loop tick):
            # no measurable delay.
            results["unmatched"] += 1
            results["server_delay"].append(0.0)
        else:
            results["server_delay"].append((now - arrived) * 1000)
        try:
            results["exchange_delay"].append((now - datetime.fromisoformat(str(item["event_time"]).replace("Z", "+00:00")).timestamp()) * 1000)
        except (KeyError, ValueError):
            pass

    try:
        async with http.ws_connect(url, headers={"Origin": settings.public_origin}, heartbeat=None, max_msg_size=0) as ws:
            results["sockets_open"] += 1
            while not stop.is_set():
                try:
                    message = await asyncio.wait_for(ws.receive(), timeout=1)
                except asyncio.TimeoutError:
                    continue
                now = time.time()
                if message.type != aiohttp.WSMsgType.TEXT:
                    if message.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                        results["socket_closes"] += 1
                        break
                    continue
                results["frames"] += 1
                if not probe:
                    # Counted without parsing: trades by their side field, items by their type field.
                    trades = message.data.count('"aggressor_side"')
                    received += trades
                    results["trades"] += trades
                    results["messages"] += message.data.count('"type":') - (1 if message.data.startswith('{"type":"batch"') else 0)
                    continue
                body = json.loads(message.data)
                items = body["items"] if body.get("type") == "batch" else [body]
                results["messages"] += len(items)
                for item in items:
                    if isinstance(item, dict):
                        take(item, now)
    except Exception:
        results["socket_failures"] += 1
    finally:
        results["per_socket_trades"].append(received)


async def run_http(http: aiohttp.ClientSession, args: argparse.Namespace, target: str, results: dict, stop: asyncio.Event, offset: float) -> None:
    plan = schedule(args.profile)
    if not plan:
        return
    started = time.monotonic() + offset
    next_at = [started if period == 60 else started + period for period, _ in plan]  # full load first, like a page load
    in_flight = [False] * len(plan)

    async def get(kind: str) -> None:
        began = time.perf_counter()
        try:
            async with http.get(target + request_url(kind, args)) as response:
                body = await response.read()
                results["bytes"][kind] += len(body)
                if response.status != 200:
                    results["errors"][kind] += 1
                    results["failures"][f"{kind} HTTP {response.status}"] += 1
        except Exception as error:
            results["errors"][kind] += 1
            results["failures"][f"{kind} {type(error).__name__}"] += 1
        results["latency"][kind].append((time.perf_counter() - began) * 1000)

    async def fire(index: int) -> None:
        in_flight[index] = True
        try:
            # A terminal sends a group together and skips a tick while the previous one is pending.
            await asyncio.gather(*(get(kind) for kind in plan[index][1]))
        finally:
            in_flight[index] = False

    tasks: set[asyncio.Task] = set()
    while not stop.is_set():
        now = time.monotonic()
        for index, (period, _) in enumerate(plan):
            if now >= next_at[index]:
                next_at[index] += period
                if not in_flight[index]:
                    task = asyncio.create_task(fire(index))
                    tasks.add(task)
                    task.add_done_callback(tasks.discard)
        await asyncio.sleep(0.05)
    if tasks:
        await asyncio.wait(tasks, timeout=30)


async def run_worker(args: argparse.Namespace, token: str, users: list[int]) -> dict:
    results = new_results()
    stop = asyncio.Event()
    # When each trade reached Redis, as a subscriber in this process saw it (same clock as the sockets).
    reference: dict[int, float] = {}
    rds = aioredis.from_url(settings.redis_url)
    pubsub = rds.pubsub()
    await pubsub.subscribe(f"trades:{args.exchange}:{args.symbol}")

    async def watch_reference() -> None:
        async for message in pubsub.listen():
            if message.get("type") == "message":
                try:
                    reference[json.loads(message["data"])["id"]] = time.time()
                except (KeyError, ValueError, TypeError):
                    pass

    async def watch_lag() -> None:
        # From the end of the ramp: connecting many sockets at once is the generator's own burst.
        await asyncio.sleep(args.ramp + 1)
        loop = asyncio.get_running_loop()
        while not stop.is_set():
            before = loop.time()
            await asyncio.sleep(LAG_PROBE_SECONDS)
            results["generator_lag"].append(max(0.0, (loop.time() - before - LAG_PROBE_SECONDS) * 1000))

    async def after(delay: float, coroutine) -> None:
        await asyncio.sleep(delay)
        await coroutine

    side = [asyncio.create_task(watch_reference()), asyncio.create_task(watch_lag())]
    await asyncio.sleep(0.5)  # the reference subscription is live before the first socket opens
    connector = aiohttp.TCPConnector(limit=0)
    async with aiohttp.ClientSession(cookies={COOKIE: token}, connector=connector, timeout=aiohttp.ClientTimeout(total=120)) as http:
        tasks = []
        targets = args.target.split(",")
        streams = (args.stream_target or args.target).split(",")
        for index in users:
            offset = args.ramp * index / max(1, args.users)
            target = targets[index % len(targets)]
            stream = streams[index % len(streams)]
            tasks.append(asyncio.create_task(after(offset, run_socket(http, args, stream, index < args.probes, results, reference, stop))))
            tasks.append(asyncio.create_task(run_http(http, args, target, results, stop, offset)))
        await asyncio.sleep(args.duration)
        stop.set()
        await asyncio.gather(*tasks, return_exceptions=True)
    for task in side:
        task.cancel()
    await asyncio.gather(*side, return_exceptions=True)
    await pubsub.aclose()
    await rds.aclose()
    return {key: dict(value) if isinstance(value, defaultdict) else value for key, value in results.items()}


def worker(args: argparse.Namespace, token: str, users: list[int]) -> dict:
    return asyncio.run(run_worker(args, token, users))


def merge(parts: list[dict]) -> dict:
    merged = new_results()
    for part in parts:
        for key, value in part.items():
            if isinstance(value, dict):
                for inner, amount in value.items():
                    merged[key][inner] += amount
            else:
                merged[key] += value
    return merged


def clickhouse_work(client, addresses: list[str], start: datetime, end: datetime) -> dict:
    """SELECTs the targets ran (by their IPs) between start and end, from ClickHouse's query log."""
    client.command("SYSTEM FLUSH LOGS")
    row = client.query(
        """
        SELECT count(), sum(query_duration_ms), sum(read_bytes), sum(read_rows)
        FROM system.query_log
        WHERE type = 'QueryFinish' AND query_kind = 'Select' AND has(arrayMap(x -> toIPv6(x), {addresses:Array(String)}), address)
          AND event_time_microseconds BETWEEN {start:DateTime64(6)} AND {end:DateTime64(6)}
        """,
        parameters={"addresses": [f"::ffff:{address}" for address in addresses], "start": start.replace(tzinfo=None), "end": end.replace(tzinfo=None)},
    ).result_rows[0]
    return {"queries": int(row[0]), "query_ms": int(row[1] or 0), "read_mb": round((row[2] or 0) / 1e6, 1), "read_rows": int(row[3] or 0)}


def spread(values: list[float]) -> dict:
    return {f"p{int(share * 100)}_ms": round(percentile(values, share) or 0) for share in (0.5, 0.95, 0.99)}


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--target", required=True, help="API base URL inside the compose network, e.g. http://loadtest-target:8000")
    parser.add_argument("--stream-target", default="", help="servers for the live sockets (default: --target)")
    parser.add_argument("--users", type=int, default=50)
    parser.add_argument("--duration", type=int, default=60)
    parser.add_argument("--ramp", type=float, default=10, help="seconds over which users connect")
    parser.add_argument("--probes", type=int, default=60, help="users whose every message is decoded and timed")
    parser.add_argument("--profile", choices=["old", "new", "sockets"], default="new")
    parser.add_argument("--exchange", default="BINANCE_USDM")
    parser.add_argument("--symbol", default="BTCUSDT")
    parser.add_argument("--interval", default="5m")
    parser.add_argument("--rows", default="10")
    parser.add_argument("--bars", type=int, default=100)
    parser.add_argument("--big", default="10")
    parser.add_argument("--label", default="")
    args = parser.parse_args()
    if settings.production:
        raise SystemExit("refusing to run against a production configuration")

    # A throwaway session for a dedicated load-test user; only its hash is stored, as for real sessions.
    pool = await asyncpg.create_pool(host=settings.postgres_host, port=settings.postgres_port, user=settings.postgres_user,
                                     password=settings.postgres_password, database=settings.postgres_db, min_size=1, max_size=2)
    user_id = await pool.fetchval(
        """INSERT INTO users (google_sub, email, name) VALUES ($1, $2, 'Load test')
           ON CONFLICT (google_sub) DO UPDATE SET last_login_at = now() RETURNING id""",
        LOADTEST_SUB, LOADTEST_EMAIL,
    )
    token = secrets.token_urlsafe(32)
    await pool.execute("INSERT INTO sessions (token_hash, user_id, expires_at, user_agent) VALUES ($1, $2, $3, 'loadtest')",
                       hash_token(token), user_id, datetime.now(timezone.utc) + timedelta(hours=2))

    ch = clickhouse_connect.get_client(host=settings.clickhouse_host, port=settings.clickhouse_port, username=settings.clickhouse_user,
                                       password=settings.clickhouse_password, database=settings.clickhouse_database, autogenerate_session_id=False)
    rds = aioredis.from_url(settings.redis_url)
    addresses = [socket.gethostbyname(urlparse(target).hostname or "") for target in (args.target + ("," + args.stream_target if args.stream_target else "")).split(",")]
    redis_before = (await rds.info("clients"))["connected_clients"]

    workers = max(1, math.ceil(args.users / USERS_PER_WORKER))
    shares = [list(range(index, args.users, workers)) for index in range(workers)]
    started = datetime.now(timezone.utc)
    try:
        with multiprocessing.get_context("spawn").Pool(workers) as processes:
            pending = processes.starmap_async(worker, [(args, token, share) for share in shares])
            await asyncio.sleep(args.duration / 2 + args.ramp / 2)
            # Mid-run: every worker also holds one reference subscription, which is not the target's.
            redis_during = (await rds.info("clients"))["connected_clients"] - workers
            parts = await asyncio.to_thread(pending.get)
    finally:
        ended = datetime.now(timezone.utc)
        # The load-test user goes too (its sessions and settings with it).
        await pool.execute("DELETE FROM users WHERE google_sub = $1", LOADTEST_SUB)
        await pool.close()
        await rds.aclose()

    results = merge(parts)
    elapsed = (ended - started).total_seconds()
    window = float(args.duration)  # rates are per second of load; slow requests finishing later are the drain
    database = clickhouse_work(ch, addresses, started, ended)
    requests = sum(len(values) for values in results["latency"].values())
    summary = {
        "label": args.label or args.profile, "profile": args.profile, "users": args.users, "seconds": args.duration,
        # Wall time includes starting the workers and waiting for slow requests after the load ends.
        "wall_seconds": round(elapsed, 1), "generator_workers": workers, "targets": len(addresses), "probes": min(args.probes, args.users),
        "generator_lag_ms": {"p99": round(percentile(results["generator_lag"], 0.99) or 0, 1), "max": round(max(results["generator_lag"], default=0), 1)},
        "http": {
            "requests": requests,
            "requests_per_user_minute": round(requests / max(1, args.users) / window * 60, 1),
            "errors": sum(results["errors"].values()),
            "failures": dict(results["failures"]),
            "mb_per_user_minute": round(sum(results["bytes"].values()) / 1e6 / max(1, args.users) / window * 60, 2),
            "endpoints": {
                kind: {"n": len(values), **spread(values), "errors": results["errors"].get(kind, 0)}
                for kind, values in sorted(results["latency"].items())
            },
        },
        "sockets": {
            "open": results["sockets_open"], "failed": results["socket_failures"], "closed_by_server": results["socket_closes"],
            "frames": results["frames"], "messages": results["messages"], "trades": results["trades"], "duplicates": results["duplicates"],
            "unmatched": results["unmatched"],
            "trades_per_socket_min": min(results["per_socket_trades"], default=0), "trades_per_socket_max": max(results["per_socket_trades"], default=0),
            "server_delay": spread(results["server_delay"]), "exchange_delay": spread(results["exchange_delay"]),
        },
        "clickhouse": {**database, "queries_per_second": round(database["queries"] / elapsed, 1)},
        "redis_connections_added": redis_during - redis_before,
    }
    print(json.dumps(summary))


if __name__ == "__main__":
    asyncio.run(main())
