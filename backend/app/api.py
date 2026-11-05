import asyncio
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from redis.asyncio import Redis
import clickhouse_connect
from .config import settings

router = APIRouter()
INTERVALS = {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600}
DISPLAY_STEPS = {0.5, 1.0, 2.0, 5.0}


def client():
    return clickhouse_connect.get_client(
        host=settings.clickhouse_host, port=settings.clickhouse_port,
        username=settings.clickhouse_user, password=settings.clickhouse_password,
        database=settings.clickhouse_database,
    )


@router.get("/health")
async def health():
    return {"status": "ok"}


@router.get("/api/v1/market/status")
async def market_status():
    return {
        "provider": "COINSWITCH", "exchange": settings.exchange,
        "symbol": settings.symbol, "price_tick": settings.price_tick,
        "price_tick_verified": False, "trade_side_source": "buyer_is_maker",
        "display_aggregation_default": 0.5,
    }


@router.get("/api/v1/footprint")
async def footprint(
    symbol: str = Query(default=settings.symbol, pattern="^[A-Z0-9]+$"),
    interval: str = Query(default=settings.default_interval),
    candles: int = Query(default=24, ge=1, le=200),
    aggregation: float = Query(default=0.5, gt=0, le=100),
):
    if interval not in INTERVALS:
        return {"error": f"Unsupported interval: {interval}"}
    # Restrict UI-supported increments to avoid accidental arbitrary ladders.
    if aggregation not in DISPLAY_STEPS:
        return {"error": f"Unsupported aggregation: {aggregation}. Choose one of {sorted(DISPLAY_STEPS)}"}

    seconds = INTERVALS[interval]
    now = datetime.now(timezone.utc)
    last_epoch = int(now.timestamp()) // seconds * seconds
    first_epoch = last_epoch - (candles - 1) * seconds
    since = datetime.fromtimestamp(first_epoch, timezone.utc)
    ch = client()
    sql = f"""
    SELECT
      toStartOfInterval(event_time, INTERVAL {seconds} SECOND) AS bucket,
      toInt64(floor(toFloat64(price) / {{step:Float64}})) AS price_index,
      sumIf(toFloat64(quantity), aggressor_side='SELL') AS bid_qty,
      sumIf(toFloat64(quantity), aggressor_side='BUY') AS ask_qty,
      sum(toFloat64(quantity)) AS total_qty
    FROM trades
    WHERE symbol={{symbol:String}} AND exchange={{exchange:String}}
      AND event_time >= {{since:DateTime64(3, 'UTC')}}
    GROUP BY bucket, price_index
    ORDER BY bucket, price_index
    """
    try:
        result = await asyncio.to_thread(
            ch.query, sql,
            parameters={"step": aggregation, "symbol": symbol,
                        "exchange": settings.exchange, "since": since},
        )
        grouped = {}
        for bucket, index, bid, ask, total in result.result_rows:
            key = bucket.astimezone(timezone.utc).isoformat()
            row_price = int(index) * aggregation
            row = {
                "price": row_price, "bid": float(bid), "ask": float(ask),
                "delta": float(ask) - float(bid), "volume": float(total),
            }
            grouped.setdefault(key, []).append(row)

        # Return a continuous time axis, including candles with no executions.
        bars = []
        for epoch in range(first_epoch, last_epoch + 1, seconds):
            key = datetime.fromtimestamp(epoch, timezone.utc).isoformat()
            rows = grouped.get(key, [])
            volume = sum(r["volume"] for r in rows)
            delta = sum(r["delta"] for r in rows)
            poc = max(rows, key=lambda r: r["volume"])["price"] if rows else None
            for row in rows:
                # Simple same-row imbalance marker; raw bid/ask quantities remain unchanged.
                row["buy_imbalance"] = row["ask"] >= row["bid"] * 3 and row["ask"] > 0
                row["sell_imbalance"] = row["bid"] >= row["ask"] * 3 and row["bid"] > 0
                row["is_poc"] = row["price"] == poc
            bars.append({"time": key, "rows": rows, "volume": volume, "delta": delta, "poc": poc})

        return {
            "symbol": symbol, "interval": interval,
            "price_tick": float(settings.price_tick), "price_tick_verified": False,
            "display_aggregation": aggregation, "raw_prices_preserved": True,
            "bars": bars,
        }
    finally:
        await asyncio.to_thread(ch.close)


@router.websocket("/ws/market")
async def market_socket(ws: WebSocket, symbol: str = settings.symbol):
    await ws.accept()
    redis = Redis.from_url(settings.redis_url, decode_responses=True)
    pubsub = redis.pubsub()
    channel = f"trades:{settings.exchange}:{symbol.upper()}"
    try:
        await pubsub.subscribe(channel)
        await ws.send_json({"type": "subscribed", "channel": channel})
        while True:
            msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
            if msg and msg.get("data"):
                await ws.send_text(msg["data"])
            else:
                await asyncio.sleep(0.02)
    except WebSocketDisconnect:
        pass
    finally:
        await pubsub.unsubscribe(channel)
        await pubsub.aclose()
        await redis.aclose()
