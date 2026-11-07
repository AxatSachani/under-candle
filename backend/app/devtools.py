"""Developer commands (never usable in production).

    python -m app.devtools login-link --email you@example.com

creates (or reuses) a local account for that email and prints a one-time sign-in link valid
for 5 minutes. It exists so the signed-in UI can be checked on a laptop without Google.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import secrets
import sys

from redis.asyncio import Redis

from .config import settings
from .db import create_pool, migrate

LINK_SECONDS = 300


async def login_link(email: str) -> str:
    pool = await create_pool()
    redis = Redis.from_url(settings.redis_url, decode_responses=True)
    try:
        await migrate(pool)
        user_id = await pool.fetchval(
            """
            INSERT INTO users (google_sub, email, name) VALUES ($1, $2, $3)
            ON CONFLICT (google_sub) DO UPDATE SET last_login_at = now()
            RETURNING id::text
            """,
            f"dev:{email.lower()}", email, email.split("@")[0],
        )
        token = secrets.token_urlsafe(32)
        await redis.set(f"devlogin:{hashlib.sha256(token.encode()).hexdigest()}", user_id, ex=LINK_SECONDS)
        return f"{settings.public_origin}/api/v1/auth/dev/consume?token={token}"
    finally:
        await pool.close()
        await redis.aclose()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)
    link = commands.add_parser("login-link", help="print a one-time local sign-in link")
    link.add_argument("--email", required=True)
    args = parser.parse_args(argv)
    if settings.production:
        print("refused: ENVIRONMENT=production", file=sys.stderr)
        return 2
    print(asyncio.run(login_link(args.email)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
