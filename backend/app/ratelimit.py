"""Per-user request limits backed by Redis (shared by every API process)."""

from __future__ import annotations

import time

from fastapi import Depends, HTTPException, Request

from .auth import User, require_user
from .config import settings


async def hit(redis, key: str, limit: int, window_seconds: int = 60) -> tuple[bool, int]:
    """Count one request in the current fixed window; (allowed, seconds until the window resets)."""
    window = int(time.time()) // window_seconds
    full_key = f"rl:{key}:{window}"
    count = await redis.incr(full_key)
    if count == 1:
        await redis.expire(full_key, window_seconds + 5)
    return count <= limit, window_seconds - int(time.time()) % window_seconds


async def research_limit(request: Request, user: User = Depends(require_user)) -> None:
    allowed, retry = await hit(request.app.state.redis, f"research:{user.id}", settings.research_rate_per_minute)
    if not allowed:
        raise HTTPException(status_code=429, detail="too many research requests; try again shortly", headers={"Retry-After": str(retry)})
