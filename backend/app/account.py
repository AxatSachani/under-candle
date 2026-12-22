"""The signed-in user's own data: terminal settings, chart drawings and saved backtests."""

from __future__ import annotations

import math
from typing import Literal

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .auth import User, require_user
from .db import encode_json
from .markets import market_for

router = APIRouter(prefix="/api/v1/me", dependencies=[Depends(require_user)])

MAX_SETTINGS_BYTES = 32_768
MAX_SAVED_BACKTESTS = 200
MAX_DRAWINGS = 200
# Drawing times are epoch milliseconds; anything past 2100 is a client bug.
MAX_DRAWING_TIME = 4_102_444_800_000


def _json_size(value: object) -> int:
    """Encoded size in bytes, the way the document will be stored (see db.encode_json)."""
    try:
        return len(encode_json(value).encode())
    except ValueError as exc:  # NaN or infinity: not storable as JSON
        raise HTTPException(status_code=422, detail="numbers must be finite") from exc


@router.get("/settings")
async def get_settings(request: Request, user: User = Depends(require_user)) -> dict[str, object]:
    row = await request.app.state.pg.fetchrow("SELECT settings, updated_at FROM user_settings WHERE user_id = $1", user.id)
    return {"settings": row["settings"] if row else {}, "updated_at": row["updated_at"].isoformat() if row else None}


@router.put("/settings")
async def put_settings(request: Request, settings: dict = Body(...), user: User = Depends(require_user)) -> dict[str, object]:
    if _json_size(settings) > MAX_SETTINGS_BYTES:
        raise HTTPException(status_code=413, detail=f"settings larger than {MAX_SETTINGS_BYTES} bytes")
    updated = await request.app.state.pg.fetchval(
        """INSERT INTO user_settings (user_id, settings) VALUES ($1, $2)
           ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now() RETURNING updated_at""",
        user.id, settings,
    )
    return {"settings": settings, "updated_at": updated.isoformat()}


class DrawingPoint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    time: int = Field(ge=0, le=MAX_DRAWING_TIME)
    price: float = Field(gt=0)

    @field_validator("price")
    @classmethod
    def finite(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("price must be a finite number")
        return value


class Drawing(BaseModel):
    """A horizontal line (one point), a trend line, a box or a range profile (two points)."""

    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,40}$")
    kind: Literal["hline", "trend", "box", "profile"]
    points: list[DrawingPoint] = Field(min_length=1, max_length=2)

    @model_validator(mode="after")
    def point_count(self) -> "Drawing":
        if len(self.points) != (1 if self.kind == "hline" else 2):
            raise ValueError(f"a {self.kind} drawing has {1 if self.kind == 'hline' else 2} point(s)")
        return self


class Drawings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    drawings: list[Drawing] = Field(max_length=MAX_DRAWINGS)

    @model_validator(mode="after")
    def unique_ids(self) -> "Drawings":
        if len({drawing.id for drawing in self.drawings}) != len(self.drawings):
            raise ValueError("drawing ids must be unique")
        return self


def _known_market(exchange: str, symbol: str) -> tuple[str, str]:
    market = market_for(exchange, symbol)
    if market is None:
        raise HTTPException(status_code=404, detail="unknown market")
    return market.exchange, market.symbol


@router.get("/drawings/{exchange}/{symbol}")
async def get_drawings(request: Request, exchange: str, symbol: str, user: User = Depends(require_user)) -> dict[str, object]:
    exchange, symbol = _known_market(exchange, symbol)
    row = await request.app.state.pg.fetchrow(
        "SELECT drawings, updated_at FROM user_drawings WHERE user_id = $1 AND exchange = $2 AND symbol = $3", user.id, exchange, symbol,
    )
    return {"drawings": row["drawings"] if row else [], "updated_at": row["updated_at"].isoformat() if row else None}


@router.put("/drawings/{exchange}/{symbol}")
async def put_drawings(request: Request, exchange: str, symbol: str, body: Drawings, user: User = Depends(require_user)) -> dict[str, object]:
    exchange, symbol = _known_market(exchange, symbol)
    drawings = [drawing.model_dump() for drawing in body.drawings]
    updated = await request.app.state.pg.fetchval(
        """INSERT INTO user_drawings (user_id, exchange, symbol, drawings) VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, exchange, symbol) DO UPDATE SET drawings = EXCLUDED.drawings, updated_at = now() RETURNING updated_at""",
        user.id, exchange, symbol, drawings,
    )
    return {"drawings": drawings, "updated_at": updated.isoformat()}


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
    if _json_size(run.model_dump()) > 65_536:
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
