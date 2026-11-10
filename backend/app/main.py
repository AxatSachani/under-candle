import asyncio
import logging
from contextlib import asynccontextmanager
from fastapi import Depends, FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from redis.asyncio import Redis
from .account import router as account_router
from .alerts import AlertEngine, router as alerts_router
from .api import close_shared_client, router, ws_router
from .auth import dev_router as auth_dev_router, require_admin, require_user, router as auth_router
from .db import create_pool, migrate
from .derivatives_api import router as derivatives_router
from .profile_api import router as profile_router
from .ratelimit import research_limit
from .research_api import prewarm_loop as research_prewarm_loop, router as research_router
from .config import settings
from .live import LiveHub
from .sharing import RESULTS
from .metrics import METRICS, KEY_PREFIX, RequestMetrics, all_snapshots, publish_loop, watch_loop_lag
from .markets import MARKETS
from .storage import Storage
from .providers.binance import BinanceFeed
from .providers.binance_spot import BinanceSpotTrades
from .public import router as public_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("orderflow")


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Starting Undercandle API")
    logger.info("INGEST_ENABLED=%s", settings.ingest_enabled)
    app.state.pg = await create_pool()
    await migrate(app.state.pg)
    app.state.storage = Storage()
    await app.state.storage.start()
    app.state.redis = app.state.storage.redis
    logger.info("Storage started")
    app.state.hub = LiveHub(settings.redis_url)
    await app.state.hub.start()
    # Shared live results are stored as encoded bytes: a client that does not decode them.
    app.state.shared_redis = Redis.from_url(settings.redis_url)
    RESULTS.attach(app.state.shared_redis)
    app.state.feeds = {market.key: BinanceFeed(app.state.storage, market) for market in MARKETS.values()}
    # Spot trades beside each perpetual, for spot vs perp CVD. Kept apart from `feeds`: they are
    # not markets (no charts, no alerts, no feed-outage rules).
    app.state.spot_feeds = {market.key: BinanceSpotTrades(app.state.storage, market) for market in MARKETS.values()} if settings.binance_spot_enabled else {}
    # Rules can be edited from any API process; only an ingesting one evaluates them.
    app.state.alerts = AlertEngine(app.state.storage, app.state.feeds, app.state.pg, evaluate=settings.ingest_enabled and settings.alerts_enabled)
    await app.state.alerts.start()
    tasks: list[asyncio.Task] = [asyncio.create_task(_expire_sessions(app)), asyncio.create_task(watch_loop_lag()), asyncio.create_task(publish_loop(app))]
    prewarm = settings.ingest_enabled if settings.research_prewarm_enabled is None else settings.research_prewarm_enabled
    if prewarm:
        tasks.append(asyncio.create_task(research_prewarm_loop()))
    if settings.ingest_enabled:
        for (exchange, symbol), feed in app.state.feeds.items():
            logger.info("Starting %s %s ingestion task", exchange, symbol)
            tasks.append(asyncio.create_task(feed.run()))
        for spot in app.state.spot_feeds.values():
            logger.info("Starting %s %s spot reference task", spot.market.exchange, spot.market.symbol)
            tasks.append(asyncio.create_task(spot.run()))
    else:
        logger.warning("Ingestion is disabled")
    try:
        yield
    finally:
        logger.info("Shutting down Undercandle API")
        try:
            await app.state.redis.delete(KEY_PREFIX + METRICS.id)
        except Exception:
            pass  # it expires on its own
        await app.state.hub.stop()
        RESULTS.attach(None)
        await app.state.shared_redis.aclose()
        await app.state.alerts.stop()
        for task in tasks:
            task.cancel()
        for task in tasks:
            try:
                await task
            except asyncio.CancelledError:
                logger.info("Ingestion task cancelled")
            except Exception:
                logger.exception("Ingestion task failed")
        try:
            for feed in [*app.state.feeds.values(), *app.state.spot_feeds.values()]:
                try:
                    await feed.stop()
                except Exception:
                    logger.exception("Feed failed to stop cleanly")
        finally:
            # Always flush queued trades to ClickHouse, even if a feed failed to stop cleanly.
            await app.state.storage.close()
            await app.state.pg.close()
            await asyncio.to_thread(close_shared_client)


async def _expire_sessions(app: FastAPI) -> None:
    while True:
        try:
            removed = await app.state.pg.execute("DELETE FROM sessions WHERE expires_at < now()")
            logger.info("Session cleanup: %s", removed)
        except Exception:
            logger.exception("Session cleanup failed")
        await asyncio.sleep(3600)


app = FastAPI(
    title="Undercandle API", version="0.6.0", lifespan=lifespan,
    # The schema documents every route; in production it is not published.
    docs_url=None if settings.production else "/docs", redoc_url=None, openapi_url=None if settings.production else "/openapi.json",
)
# Footprint responses are large, highly repetitive JSON.
# Level 5: a 330 kB chart compresses in ~3 ms to 40 kB; the default level 9 takes ~21 ms for 36 kB,
# paid per response on the event loop.
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=5)
# Outermost, so it times everything, compression included.
app.add_middleware(RequestMetrics)

UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


@app.middleware("http")
async def same_origin_writes(request: Request, call_next):
    """State-changing API calls must come from our own pages (defence against CSRF on top of
    SameSite=Lax cookies). Browsers always send Origin on these requests."""
    if request.method in UNSAFE_METHODS and request.url.path.startswith("/api/"):
        if request.headers.get("origin") != settings.public_origin:
            return JSONResponse({"detail": "cross-origin request refused"}, status_code=403)
    return await call_next(request)


signed_in = [Depends(require_user)]
app.include_router(auth_router)
if not settings.production:
    app.include_router(auth_dev_router)
app.include_router(account_router)
app.include_router(public_router)
app.include_router(router, dependencies=signed_in)
app.include_router(derivatives_router, dependencies=signed_in)
app.include_router(profile_router, dependencies=signed_in)
app.include_router(ws_router)
app.include_router(research_router, dependencies=[*signed_in, Depends(research_limit)])
app.include_router(alerts_router, dependencies=signed_in)


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    """Liveness: the process is serving requests."""
    return {"status": "ok"}


def _clickhouse_ping() -> None:
    from .api import client

    ch = client()
    try:
        ch.query("SELECT 1")
    finally:
        ch.close()


@app.get("/readyz")
async def readyz(request: Request) -> JSONResponse:
    """Readiness: Postgres, Redis and ClickHouse answer."""
    checks: dict[str, str] = {}
    try:
        await request.app.state.pg.fetchval("SELECT 1")
        checks["postgres"] = "ok"
    except Exception as exc:
        checks["postgres"] = f"error: {type(exc).__name__}"
    try:
        await request.app.state.redis.ping()
        checks["redis"] = "ok"
    except Exception as exc:
        checks["redis"] = f"error: {type(exc).__name__}"
    try:
        await asyncio.to_thread(_clickhouse_ping)
        checks["clickhouse"] = "ok"
    except Exception as exc:
        checks["clickhouse"] = f"error: {type(exc).__name__}"
    ready = all(value == "ok" for value in checks.values())
    return JSONResponse({"status": "ok" if ready else "degraded", "checks": checks}, status_code=200 if ready else 503)


@app.get("/api/v1/admin/metrics", dependencies=[Depends(require_admin)])
async def admin_metrics(request: Request) -> dict[str, object]:
    """Every running backend process's latest snapshot (see metrics.py), for the status page."""
    return {"processes": await all_snapshots(request.app.state.redis), "publish_seconds": 5}


@app.get("/api")
async def root():
    return {"name": "Undercandle API"}
