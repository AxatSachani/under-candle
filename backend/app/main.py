import asyncio
import logging
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from .alerts import AlertEngine, router as alerts_router
from .api import router
from .research_api import router as research_router
from .config import settings
from .markets import MARKETS
from .storage import Storage
from .providers.binance import BinanceFeed

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("orderflow")


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Starting Order Flow Intelligence API")
    logger.info("INGEST_ENABLED=%s", settings.ingest_enabled)
    app.state.storage = Storage()
    await app.state.storage.start()
    logger.info("Storage started")
    app.state.feeds = {exchange: BinanceFeed(app.state.storage, market) for exchange, market in MARKETS.items()}
    # Rules can be edited from any API process; only an ingesting one evaluates them.
    app.state.alerts = AlertEngine(app.state.storage, app.state.feeds, evaluate=settings.ingest_enabled and settings.alerts_enabled)
    await app.state.alerts.start()
    tasks: list[asyncio.Task] = []
    if settings.ingest_enabled:
        for exchange, feed in app.state.feeds.items():
            logger.info("Starting %s ingestion task", exchange)
            tasks.append(asyncio.create_task(feed.run()))
    else:
        logger.warning("Ingestion is disabled")
    try:
        yield
    finally:
        logger.info("Shutting down Order Flow Intelligence API")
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
            for feed in app.state.feeds.values():
                try:
                    await feed.stop()
                except Exception:
                    logger.exception("Feed failed to stop cleanly")
        finally:
            # Always flush queued trades to ClickHouse, even if a feed failed to stop cleanly.
            await app.state.storage.close()


app = FastAPI(title="Order Flow Intelligence API", version="0.5.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip() for origin in settings.cors_origins.split(",") if origin.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
# Footprint responses are large, highly repetitive JSON.
app.add_middleware(GZipMiddleware, minimum_size=1024)
app.include_router(router)
app.include_router(research_router)
app.include_router(alerts_router)


@app.get("/")
async def root():
    return {"name": "Order Flow Intelligence API", "docs": "/docs"}
