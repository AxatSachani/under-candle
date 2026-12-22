"""PostgreSQL: accounts, sessions and per-user data (market data is in ClickHouse).

Migrations are the numbered files in backend/pg, applied once each in order inside a
transaction, under an advisory lock so concurrent backends cannot race. An applied file
must not change afterwards: its checksum is recorded and checked at every start.
"""

from __future__ import annotations

import hashlib
import json
import logging
from pathlib import Path

import asyncpg

from .config import settings

logger = logging.getLogger("orderflow.db")

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "pg"
MIGRATION_LOCK = 0x0F1_0F1  # advisory lock key


def encode_json(value) -> str:
    """Compact JSON for the json/jsonb columns, which hold user-supplied documents (settings,
    drawings, alert rules, saved backtests). Standard-library json rather than orjson: orjson 3.13.0,
    the latest release, has unfixed memory-safety advisories in dumps() and loads() (PYSEC-2026-4403
    to 4406) that crafted input can reach. Market data, which users do not supply, still uses orjson."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


async def _init_connection(connection: asyncpg.Connection) -> None:
    for kind in ("json", "jsonb"):
        await connection.set_type_codec(kind, encoder=encode_json, decoder=json.loads, schema="pg_catalog")


async def create_pool() -> asyncpg.Pool:
    return await asyncpg.create_pool(
        host=settings.postgres_host, port=settings.postgres_port, user=settings.postgres_user,
        password=settings.postgres_password, database=settings.postgres_db,
        min_size=1, max_size=10, command_timeout=30, init=_init_connection,
    )


async def migrate(pool: asyncpg.Pool, directory: Path = MIGRATIONS_DIR) -> list[str]:
    """Apply pending migrations; returns the names applied now."""
    applied_now: list[str] = []
    async with pool.acquire() as connection:
        await connection.execute("SELECT pg_advisory_lock($1)", MIGRATION_LOCK)
        try:
            await connection.execute(
                """CREATE TABLE IF NOT EXISTS schema_migrations (
                       name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())"""
            )
            done = {row["name"]: row["checksum"] for row in await connection.fetch("SELECT name, checksum FROM schema_migrations")}
            for path in sorted(directory.glob("*.sql")):
                text = path.read_text()
                checksum = hashlib.sha256(text.encode()).hexdigest()
                if path.name in done:
                    if done[path.name] != checksum:
                        raise RuntimeError(f"migration {path.name} changed after it was applied; add a new migration instead")
                    continue
                async with connection.transaction():
                    await connection.execute(text)
                    await connection.execute("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", path.name, checksum)
                applied_now.append(path.name)
                logger.info("Applied Postgres migration %s", path.name)
        finally:
            await connection.execute("SELECT pg_advisory_unlock($1)", MIGRATION_LOCK)
    return applied_now
