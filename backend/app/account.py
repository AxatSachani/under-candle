"""The signed-in user's own data: terminal settings and saved backtests."""

from __future__ import annotations

import orjson
from fastapi import APIRouter, Body, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .auth import User, require_user

router = APIRouter(prefix="/api/v1/me", dependencies=[Depends(require_user)])

MAX_SETTINGS_BYTES = 32_768
MAX_SAVED_BACKTESTS = 200


@router.get("/settings")
async def get_settings(request: Request, user: User = Depends(require_user)) -> dict[str, object]:
    row = await request.app.state.pg.fetchrow("SELECT settings, updated_at FROM user_settings WHERE user_id = $1", user.id)
    return {"settings": row["settings"] if row else {}, "updated_at": row["updated_at"].isoformat() if row else None}


@router.put("/settings")
async def put_settings(request: Request, settings: dict = Body(...), user: User = Depends(require_user)) -> dict[str, object]:
    if len(orjson.dumps(settings)) > MAX_SETTINGS_BYTES:
        raise HTTPException(status_code=413, detail=f"settings larger than {MAX_SETTINGS_BYTES} bytes")
    updated = await request.app.state.pg.fetchval(
        """INSERT INTO user_settings (user_id, settings) VALUES ($1, $2)
           ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now() RETURNING updated_at""",
        user.id, settings,
    )
    return {"settings": settings, "updated_at": updated.isoformat()}


class SavedBacktest(BaseModel):
    name: str = Field(default="", max_length=120)
    request: dict
    summary: dict


@router.get("/backtests")
async def list_backtests(request: Request, user: User = Depends(require_user)) -> dict[str, object]:
    rows = await request.app.state.pg.fetch(
        "SELECT id::text, name, created_at, request, summary FROM backtest_runs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
        user.id, MAX_SAVED_BACKTESTS,
    )
    return {"backtests": [{**dict(row), "created_at": row["created_at"].isoformat()} for row in rows]}


@router.post("/backtests", status_code=201)
async def save_backtest(request: Request, run: SavedBacktest, user: User = Depends(require_user)) -> dict[str, object]:
    if len(orjson.dumps(run.model_dump())) > 65_536:
        raise HTTPException(status_code=413, detail="saved backtest too large")
    pool = request.app.state.pg
    if await pool.fetchval("SELECT count(*) FROM backtest_runs WHERE user_id = $1", user.id) >= MAX_SAVED_BACKTESTS:
        raise HTTPException(status_code=409, detail=f"at most {MAX_SAVED_BACKTESTS} saved backtests")
    row = await pool.fetchrow(
        "INSERT INTO backtest_runs (user_id, name, request, summary) VALUES ($1, $2, $3, $4) RETURNING id::text, created_at",
        user.id, run.name, run.request, run.summary,
    )
    return {"id": row["id"], "created_at": row["created_at"].isoformat()}


@router.delete("/backtests/{run_id}", status_code=204)
async def delete_backtest(request: Request, run_id: str, user: User = Depends(require_user)) -> None:
    deleted = await request.app.state.pg.fetchval(
        "DELETE FROM backtest_runs WHERE id::text = $1 AND user_id = $2 RETURNING id", run_id, user.id,
    )
    if deleted is None:
        raise HTTPException(status_code=404, detail="no such backtest")
