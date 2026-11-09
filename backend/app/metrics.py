"""Process metrics for the status page: what every backend process is doing right now.

Each process (the ingester, every api copy, research) counts its HTTP requests, ClickHouse
queries, live sockets and event-loop lag in memory, and every few seconds publishes a snapshot
with per-second rates to Redis (`metrics:process:<id>`, expiring shortly after), so one admin
request through any api copy sees all of them. Nothing here is stored long term.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import socket
import threading
import time
from collections import defaultdict, deque
from typing import Any

from .config import settings

logger = logging.getLogger("orderflow.metrics")

PUBLISH_SECONDS = 5.0
SNAPSHOT_TTL_SECONDS = 20
KEY_PREFIX = "metrics:process:"
LAG_PROBE_SECONDS = 0.5
# Recent request durations kept per route for its percentiles.
DURATIONS_KEPT = 512


def _percentile(values: list[float], share: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(share * len(ordered)))]


def _rss_mib() -> float | None:
    """Resident memory now (Linux /proc); None where it cannot be read."""
    try:
        with open("/proc/self/status") as status:
            for line in status:
                if line.startswith("VmRSS:"):
                    return round(int(line.split()[1]) / 1024, 1)
    except OSError:
        pass
    return None


def process_role() -> str:
    if settings.role:
        return settings.role
    if settings.ingest_enabled:
        return "ingester"
    return "research" if settings.research_prewarm_enabled else "api"


class Metrics:
    """Counters for one process. Request and query counters are updated from the event loop and
    from worker threads (ClickHouse queries run in threads), so they are guarded by a lock."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.started = time.time()
        self.id = f"{process_role()}:{socket.gethostname()}:{os.getpid()}"
        self.requests: dict[str, int] = defaultdict(int)
        self.errors: dict[str, int] = defaultdict(int)
        self.durations: dict[str, deque[float]] = defaultdict(lambda: deque(maxlen=DURATIONS_KEPT))
        self.in_flight = 0
        self.queries = 0
        self.query_seconds = 0.0
        self.query_errors = 0
        # Time queries waited for a read slot (api.clickhouse_read_concurrency).
        self.query_wait_seconds = 0.0
        self.query_waits = 0
        self.sockets_open = 0
        self.sockets_opened = 0
        self.socket_overflows = 0
        self.shared_hits = 0
        self.shared_misses = 0
        # Live results another process computed (taken from Redis).
        self.shared_remote_hits = 0
        self.lag_ms: deque[float] = deque(maxlen=int(60 / LAG_PROBE_SECONDS))
        self._previous: dict[str, float] | None = None

    def observe_request(self, route: str, status: int, seconds: float) -> None:
        with self.lock:
            self.requests[route] += 1
            if status >= 500:
                self.errors[route] += 1
            self.durations[route].append(seconds * 1000)

    def observe_query(self, seconds: float, ok: bool) -> None:
        with self.lock:
            self.queries += 1
            self.query_seconds += seconds
            if not ok:
                self.query_errors += 1

    def observe_query_wait(self, seconds: float) -> None:
        if seconds < 0.001:
            return
        with self.lock:
            self.query_waits += 1
            self.query_wait_seconds += seconds

    def snapshot(self, extra: dict[str, Any] | None = None) -> dict[str, Any]:
        """Totals, recent percentiles and per-second rates since the previous snapshot."""
        now = time.time()
        times = os.times()
        cpu = times.user + times.system
        with self.lock:
            totals = {
                "requests": float(sum(self.requests.values())), "errors": float(sum(self.errors.values())),
                "queries": float(self.queries), "query_seconds": self.query_seconds, "cpu": cpu, "at": now,
                "shared_hits": float(self.shared_hits), "shared_misses": float(self.shared_misses),
            }
            routes = {
                route: {"count": count, "errors": self.errors.get(route, 0),
                        "p50_ms": round(_percentile(list(self.durations[route]), 0.5) or 0, 1),
                        "p95_ms": round(_percentile(list(self.durations[route]), 0.95) or 0, 1)}
                for route, count in self.requests.items()
            }
            lag = list(self.lag_ms)
        previous, self._previous = self._previous, totals
        rates: dict[str, float | None] = {}
        if previous and now > previous["at"]:
            span = now - previous["at"]
            rates = {
                "requests_per_s": round((totals["requests"] - previous["requests"]) / span, 2),
                "errors_per_s": round((totals["errors"] - previous["errors"]) / span, 2),
                "queries_per_s": round((totals["queries"] - previous["queries"]) / span, 2),
                # Share of one core spent waiting on ClickHouse, summed over concurrent queries.
                "query_load": round((totals["query_seconds"] - previous["query_seconds"]) / span, 3),
                "cpu_pct": round((totals["cpu"] - previous["cpu"]) / span * 100, 1),
                "shared_hits_per_s": round((totals["shared_hits"] - previous["shared_hits"]) / span, 2),
            }
        return {
            "id": self.id, "role": process_role(), "pid": os.getpid(), "host": socket.gethostname(),
            "uptime_s": round(now - self.started), "at": now,
            "rss_mib": _rss_mib(), "cpu_seconds": round(cpu, 1),
            "loop_lag_ms": {"p50": round(_percentile(lag, 0.5) or 0, 1), "p99": round(_percentile(lag, 0.99) or 0, 1), "max": round(max(lag, default=0), 1)},
            "http": {"in_flight": self.in_flight, "requests": int(totals["requests"]), "errors": int(totals["errors"]), "routes": routes},
            "clickhouse": {"queries": self.queries, "errors": self.query_errors, "seconds": round(self.query_seconds, 1),
                           "waited": self.query_waits, "wait_seconds": round(self.query_wait_seconds, 1)},
            "sockets": {"open": self.sockets_open, "opened": self.sockets_opened, "closed_behind": self.socket_overflows},
            "shared": {"hits": self.shared_hits, "misses": self.shared_misses, "remote_hits": self.shared_remote_hits},
            "rates": rates,
            **(extra or {}),
        }


METRICS = Metrics()


class RequestMetrics:
    """ASGI middleware: counts and times every HTTP request by its route template (so
    /api/v1/me/drawings/{exchange}/{symbol} is one route, whatever the market)."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = time.perf_counter()
        status = 500

        async def record_status(message: dict) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        METRICS.in_flight += 1
        try:
            await self.app(scope, receive, record_status)
        finally:
            METRICS.in_flight -= 1
            route = getattr(scope.get("route"), "path", None) or "(no route)"
            METRICS.observe_request(route, status, time.perf_counter() - started)


async def watch_loop_lag() -> None:
    """How late the event loop wakes a sleeping task: CPU-heavy work on the loop shows up here
    before it shows up anywhere else (live sockets are sent from the same loop)."""
    loop = asyncio.get_running_loop()
    while True:
        before = loop.time()
        await asyncio.sleep(LAG_PROBE_SECONDS)
        METRICS.lag_ms.append(max(0.0, (loop.time() - before - LAG_PROBE_SECONDS) * 1000))


async def publish_loop(app: Any) -> None:
    """Every few seconds, this process's snapshot goes to Redis for the status page."""
    while True:
        await asyncio.sleep(PUBLISH_SECONDS)
        try:
            extra: dict[str, Any] = {}
            hub = getattr(app.state, "hub", None)
            if hub is not None:
                extra["live"] = {"received": hub.received, "delivered": hub.delivered, "channels": len(hub.subscribers)}
            if settings.ingest_enabled:
                extra["storage"] = app.state.storage.status()
                feeds = [*app.state.feeds.values(), *getattr(app.state, "spot_feeds", {}).values()]
                extra["feeds"] = {feed.market.id: feed.status() for feed in feeds if hasattr(feed, "status")}
            snapshot = METRICS.snapshot(extra)
            await app.state.redis.set(KEY_PREFIX + METRICS.id, json.dumps(snapshot, default=str), ex=SNAPSHOT_TTL_SECONDS)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Metrics snapshot not published: %s", exc)


async def all_snapshots(redis: Any) -> list[dict[str, Any]]:
    """The latest snapshot of every running backend process."""
    keys = [key async for key in redis.scan_iter(match=KEY_PREFIX + "*", count=100)]
    values = await redis.mget(keys) if keys else []
    snapshots = [json.loads(value) for value in values if value]
    return sorted(snapshots, key=lambda item: (item.get("role", ""), item.get("id", "")))
