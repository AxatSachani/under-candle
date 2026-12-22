"""Sign-in with Google (OAuth 2.0 authorization code flow with PKCE) and server-side sessions.

Flow: /auth/google/login stores a random state (with the PKCE verifier, a nonce and where to
return) in Redis for 10 minutes, gives the same state to the browser in a short-lived HttpOnly
cookie, and redirects to Google. Google redirects back to /auth/google/callback with a code;
the callback only goes on if the state matches this browser's cookie (so a callback link made by
someone else cannot sign a victim into their account). The code is exchanged server-side (client secret + PKCE
verifier) for an ID token. The token's signature is checked against Google's published
keys, along with issuer, audience (our client ID), expiry, nonce and a verified email.

A session is a random 256-bit token in an HttpOnly, SameSite=Lax cookie (Secure over
https); Postgres stores only its SHA-256 hash, so a database leak exposes no usable
sessions. State-changing requests must also come from our own origin (checked in main).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlencode

import aiohttp
import jwt
import orjson
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import RedirectResponse, Response

from .config import settings

logger = logging.getLogger("orderflow.auth")

COOKIE = "ofi_session"
# Binds a sign-in to the browser that started it (login CSRF); sent only to the Google routes.
STATE_COOKIE = "ofi_oauth_state"
STATE_COOKIE_PATH = "/api/v1/auth/google"
GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
GOOGLE_KEYS = "https://www.googleapis.com/oauth2/v3/certs"
GOOGLE_ISSUERS = ("https://accounts.google.com", "accounts.google.com")
STATE_SECONDS = 600
# last_seen_at is refreshed at most this often per session.
TOUCH_SECONDS = 300

_keys = jwt.PyJWKClient(GOOGLE_KEYS, cache_keys=True, lifespan=3600)


@dataclass(frozen=True)
class User:
    id: str
    email: str
    name: str
    picture_url: str
    role: str

    def public(self) -> dict[str, str]:
        return {"id": self.id, "email": self.email, "name": self.name, "picture_url": self.picture_url, "role": self.role}


def hash_token(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


def safe_return_to(value: str | None) -> str:
    """Only same-site relative paths, so the login can never redirect elsewhere."""
    if not value or not value.startswith("/") or value.startswith("//") or "\\" in value or any(ord(c) < 32 for c in value):
        return "/"
    return value


def email_allowed(email: str, allowlist: str = "") -> bool:
    entries = [entry.strip().lower() for entry in (allowlist or settings.auth_allowed_emails).split(",") if entry.strip()]
    if not entries:
        return True
    email = email.lower()
    return any(email == entry or (entry.startswith("@") and email.endswith(entry)) for entry in entries)


def pkce_challenge(verifier: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()


def verify_id_token(token: str, *, nonce: str, client_id: str, signing_key: Any = None) -> dict[str, Any]:
    """Claims of a Google ID token, or ValueError. `signing_key` is for tests."""
    try:
        key = signing_key if signing_key is not None else _keys.get_signing_key_from_jwt(token).key
        claims = jwt.decode(token, key, algorithms=["RS256"], audience=client_id, options={"require": ["exp", "iat", "iss", "sub", "aud"]})
    except jwt.PyJWTError as exc:
        raise ValueError(f"invalid ID token: {exc}") from exc
    if claims.get("iss") not in GOOGLE_ISSUERS:
        raise ValueError("ID token from an unexpected issuer")
    if not secrets.compare_digest(str(claims.get("nonce", "")), nonce):
        raise ValueError("ID token nonce does not match")
    if not claims.get("email") or claims.get("email_verified") is not True:
        raise ValueError("Google account email is not verified")
    return claims


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else ""


async def create_session(pool, user_id: str, *, user_agent: str = "", ip: str = "") -> str:
    token = secrets.token_urlsafe(32)
    await pool.execute(
        "INSERT INTO sessions (token_hash, user_id, expires_at, user_agent, ip) VALUES ($1, $2, $3, $4, $5)",
        hash_token(token), user_id, datetime.now(timezone.utc) + timedelta(days=settings.session_days), user_agent[:300], ip[:64],
    )
    return token


async def user_for_token(pool, token: str | None) -> User | None:
    if not token or len(token) > 200:
        return None
    row = await pool.fetchrow(
        """
        SELECT u.id::text AS id, u.email, u.name, u.picture_url, u.role, s.last_seen_at
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now() AND u.status = 'active'
        """,
        hash_token(token),
    )
    if row is None:
        return None
    if (datetime.now(timezone.utc) - row["last_seen_at"]).total_seconds() > TOUCH_SECONDS:
        await pool.execute("UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1", hash_token(token))
    return User(row["id"], row["email"], row["name"], row["picture_url"], row["role"])


def set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        COOKIE, token, max_age=settings.session_days * 86_400, httponly=True, secure=settings.secure_cookies, samesite="lax", path="/",
    )


async def require_user(request: Request) -> User:
    """FastAPI dependency: the signed-in user, or 401."""
    cached = getattr(request.state, "user", None)
    if cached is not None:
        return cached
    user = await user_for_token(request.app.state.pg, request.cookies.get(COOKIE))
    if user is None:
        raise HTTPException(status_code=401, detail="sign in required")
    request.state.user = user
    return user


def is_admin(user: User) -> bool:
    return user.role == "admin" or user.email.strip().lower() in {entry.strip().lower() for entry in settings.admin_emails.split(",") if entry.strip()}


async def require_admin(request: Request) -> User:
    """FastAPI dependency: a signed-in admin (role 'admin' or listed in ADMIN_EMAILS), or 403."""
    user = await require_user(request)
    if not is_admin(user):
        raise HTTPException(status_code=403, detail="admins only")
    return user


async def upsert_google_user(pool, claims: dict[str, Any]) -> tuple[str, str]:
    row = await pool.fetchrow(
        """
        INSERT INTO users (google_sub, email, name, picture_url) VALUES ($1, $2, $3, $4)
        ON CONFLICT (google_sub) DO UPDATE
          SET email = EXCLUDED.email, name = EXCLUDED.name, picture_url = EXCLUDED.picture_url, last_login_at = now()
        RETURNING id::text, status
        """,
        claims["sub"], claims["email"], str(claims.get("name", ""))[:200], str(claims.get("picture", ""))[:500],
    )
    return row["id"], row["status"]


# -- routes -------------------------------------------------------------------------------

router = APIRouter(prefix="/api/v1/auth")


def _login_error(code: str) -> RedirectResponse:
    return RedirectResponse(f"/login?error={code}", status_code=303)


@router.get("/google/login")
async def google_login(request: Request, return_to: str = "/") -> RedirectResponse:
    if not settings.google_client_id or not settings.google_client_secret:
        raise HTTPException(status_code=503, detail="Google sign-in is not configured")
    state, verifier, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(64), secrets.token_urlsafe(32)
    await request.app.state.redis.set(
        f"oauth:{state}", orjson.dumps({"verifier": verifier, "nonce": nonce, "return_to": safe_return_to(return_to)}), ex=STATE_SECONDS,
    )
    query = urlencode({
        "client_id": settings.google_client_id, "redirect_uri": settings.google_redirect_uri, "response_type": "code",
        "scope": "openid email profile", "state": state, "nonce": nonce,
        "code_challenge": pkce_challenge(verifier), "code_challenge_method": "S256", "prompt": "select_account",
    })
    response = RedirectResponse(f"{GOOGLE_AUTHORIZE}?{query}", status_code=303)
    # SameSite=Lax: sent on Google's top-level redirect back to the callback.
    response.set_cookie(
        STATE_COOKIE, state, max_age=STATE_SECONDS, httponly=True, secure=settings.secure_cookies, samesite="lax", path=STATE_COOKIE_PATH,
    )
    return response


@router.get("/google/callback")
async def google_callback(request: Request, code: str = "", state: str = "", error: str = "") -> RedirectResponse:
    response = await _finish_google_login(request, code, state, error)
    # The state cookie is single-use, whatever the outcome.
    response.delete_cookie(STATE_COOKIE, path=STATE_COOKIE_PATH, secure=settings.secure_cookies, httponly=True, samesite="lax")
    return response


async def _finish_google_login(request: Request, code: str, state: str, error: str) -> RedirectResponse:
    if error:
        return _login_error("cancelled" if error == "access_denied" else "google")
    # Without this check anyone could start a sign-in with their own Google account, stop at the
    # callback link and send it to a victim, who would then work (and save drawings, alerts and
    # settings) inside the attacker's account.
    if not state or not secrets.compare_digest(request.cookies.get(STATE_COOKIE, "").encode(), state.encode()):
        return _login_error("expired")
    stored = await request.app.state.redis.getdel(f"oauth:{state}")
    if not stored or not code:
        return _login_error("expired")
    pending = orjson.loads(stored)
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as http:
            async with http.post(GOOGLE_TOKEN, data={
                "code": code, "client_id": settings.google_client_id, "client_secret": settings.google_client_secret,
                "redirect_uri": settings.google_redirect_uri, "grant_type": "authorization_code", "code_verifier": pending["verifier"],
            }) as response:
                body = await response.json(content_type=None)
                if response.status != 200 or "id_token" not in body:
                    logger.warning("Google token exchange failed: HTTP %s %s", response.status, body.get("error"))
                    return _login_error("google")
        claims = await asyncio.to_thread(verify_id_token, body["id_token"], nonce=pending["nonce"], client_id=settings.google_client_id)
    except ValueError as exc:
        logger.warning("Rejected Google sign-in: %s", exc)
        return _login_error("google")
    except aiohttp.ClientError:
        logger.exception("Could not reach Google")
        return _login_error("google")
    if not email_allowed(claims["email"]):
        return _login_error("not_allowed")
    pool = request.app.state.pg
    user_id, status = await upsert_google_user(pool, claims)
    if status != "active":
        return _login_error("disabled")
    token = await create_session(pool, user_id, user_agent=request.headers.get("user-agent", ""), ip=_client_ip(request))
    logger.info("User %s signed in", user_id)
    response = RedirectResponse(pending["return_to"], status_code=303)
    set_session_cookie(response, token)
    return response


@router.post("/logout", status_code=204)
async def logout(request: Request) -> Response:
    token = request.cookies.get(COOKIE)
    if token:
        await request.app.state.pg.execute("DELETE FROM sessions WHERE token_hash = $1", hash_token(token))
    response = Response(status_code=204)
    response.delete_cookie(COOKIE, path="/", secure=settings.secure_cookies, httponly=True, samesite="lax")
    return response


@router.get("/me")
async def me(request: Request) -> dict[str, object]:
    user = await require_user(request)
    return {"user": user.public(), "google_configured": bool(settings.google_client_id)}


@router.get("/config")
async def auth_config() -> dict[str, object]:
    """Public: whether sign-in is available (the login page uses it)."""
    return {"google": bool(settings.google_client_id and settings.google_client_secret), "dev_login": not settings.production}


# -- development sign-in --------------------------------------------------------------------
# Lets a developer (or an automated UI check) sign in on a laptop without a Google account:
# `python -m app.devtools login-link --email you@example.com` prints a one-time link valid for
# 5 minutes. The route is never registered when ENVIRONMENT=production.

dev_router = APIRouter(prefix="/api/v1/auth/dev")


@dev_router.get("/consume")
async def dev_consume(request: Request, token: str) -> RedirectResponse:
    user_id = await request.app.state.redis.getdel(f"devlogin:{hashlib.sha256(token.encode()).hexdigest()}")
    if not user_id:
        return _login_error("expired")
    session = await create_session(request.app.state.pg, user_id.decode() if isinstance(user_id, bytes) else user_id,
                                   user_agent=request.headers.get("user-agent", ""), ip=_client_ip(request))
    response = RedirectResponse("/", status_code=303)
    set_session_cookie(response, session)
    return response
