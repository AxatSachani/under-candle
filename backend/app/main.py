import asyncio
import logging
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from .api import router
from .config import settings
from .storage import Storage
from .providers.coinswitch import CoinSwitchFeed

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("orderflow")


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Starting Order Flow Intelligence API")
    logger.info("INGEST_ENABLED=%s", settings.ingest_enabled)
    app.state.storage = Storage()
    await app.state.storage.start()
    logger.info("Storage started")
    app.state.feed = CoinSwitchFeed(app.state.storage)
    task = None
    if settings.ingest_enabled:
        logger.info("Starting CoinSwitch ingestion task")
        task = asyncio.create_task(app.state.feed.run())
    else:
        logger.warning("CoinSwitch ingestion is disabled")
    try:
        yield
    finally:
        logger.info("Shutting down Order Flow Intelligence API")
        if task:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                logger.info("Ingestion task cancelled")
        try:
            await app.state.feed.stop()
        finally:
            # Always flush queued trades to ClickHouse, even if the feed failed to stop cleanly.
            await app.state.storage.close()


app = FastAPI(title="Order Flow Intelligence API", version="0.2.0", lifespan=lifespan)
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


@app.get("/")
async def root():
    return {"name": "Order Flow Intelligence API", "docs": "/docs"}
