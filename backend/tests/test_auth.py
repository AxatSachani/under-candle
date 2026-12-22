import time

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app import auth

CLIENT_ID = "client-123.apps.example"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def google_token(**overrides) -> str:
    now = int(time.time())
    claims = {
        "iss": "https://accounts.google.com", "aud": CLIENT_ID, "sub": "1234567890", "iat": now, "exp": now + 600,
        "email": "trader@example.com", "email_verified": True, "nonce": "n-1", "name": "Trader",
    }
    claims.update(overrides)
    claims = {key: value for key, value in claims.items() if value is not None}
    return jwt.encode(claims, KEY, algorithm="RS256")


def verify(token: str, nonce: str = "n-1"):
    return auth.verify_id_token(token, nonce=nonce, client_id=CLIENT_ID, signing_key=KEY.public_key())


def test_a_valid_google_id_token_is_accepted() -> None:
    claims = verify(google_token())
    assert (claims["sub"], claims["email"]) == ("1234567890", "trader@example.com")


@pytest.mark.parametrize("overrides,nonce", [
    ({"aud": "someone-else"}, "n-1"),  # issued to another client
    ({"iss": "https://evil.example"}, "n-1"),
    ({"exp": int(time.time()) - 10}, "n-1"),  # expired
    ({}, "n-2"),  # nonce from another login attempt (replay)
    ({"email_verified": False}, "n-1"),
    ({"email_verified": None}, "n-1"),
    ({"email": None}, "n-1"),
])
def test_invalid_id_tokens_are_rejected(overrides, nonce) -> None:
    with pytest.raises(ValueError):
        verify(google_token(**overrides), nonce)


def test_tokens_signed_by_another_key_are_rejected() -> None:
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    forged = jwt.encode({"iss": "https://accounts.google.com", "aud": CLIENT_ID, "sub": "1", "iat": int(time.time()),
                         "exp": int(time.time()) + 60, "email": "x@example.com", "email_verified": True, "nonce": "n-1"}, other, algorithm="RS256")
    with pytest.raises(ValueError):
        verify(forged)


@pytest.mark.parametrize("value,expected", [
    ("/research?x=1", "/research?x=1"), ("/", "/"), (None, "/"), ("", "/"),
    ("https://evil.example", "/"), ("//evil.example", "/"), ("/\\evil.example", "/"), ("/ok\nSet-Cookie:x", "/"),
])
def test_return_paths_cannot_leave_the_site(value, expected) -> None:
    assert auth.safe_return_to(value) == expected


def test_allowlist_matches_emails_and_domains() -> None:
    assert auth.email_allowed("anyone@example.com", "")
    assert auth.email_allowed("Trader@Firm.com", "@firm.com, boss@other.org")
    assert auth.email_allowed("boss@other.org", "@firm.com, boss@other.org")
    assert not auth.email_allowed("trader@firm.com.evil.io", "@firm.com")
    assert not auth.email_allowed("x@other.org", "@firm.com, boss@other.org")


def test_pkce_challenge_is_the_rfc7636_example() -> None:
    assert auth.pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"


def test_only_a_hash_of_the_session_token_is_stored() -> None:
    assert auth.hash_token("abc") != b"abc" and len(auth.hash_token("abc")) == 32


class FakeRedis:
    def __init__(self) -> None:
        self.values: dict[str, bytes] = {}
        self.taken: list[str] = []

    async def set(self, key: str, value: bytes, ex: int) -> None:
        self.values[key] = value

    async def getdel(self, key: str):
        self.taken.append(key)
        return self.values.pop(key, None)


def google_client(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    monkeypatch.setattr(auth.settings, "google_client_id", CLIENT_ID)
    monkeypatch.setattr(auth.settings, "google_client_secret", "secret")
    app = FastAPI()
    app.include_router(auth.router)
    app.state.redis = FakeRedis()
    return TestClient(app, follow_redirects=False), app.state.redis


def test_sign_in_gives_the_browser_its_state_in_a_cookie(monkeypatch) -> None:
    http, redis = google_client(monkeypatch)
    response = http.get("/api/v1/auth/google/login", params={"return_to": "/terminal"})
    assert response.status_code == 303 and response.headers["location"].startswith(auth.GOOGLE_AUTHORIZE)
    state = response.cookies[auth.STATE_COOKIE]
    assert f"state={state}" in response.headers["location"] and f"oauth:{state}" in redis.values
    cookie = response.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=lax" in cookie and f"path={auth.STATE_COOKIE_PATH}" in cookie


def test_a_callback_link_from_someone_elses_sign_in_is_refused(monkeypatch) -> None:
    """Login CSRF: the attacker's state is valid in Redis, but this browser never started it."""
    http, redis = google_client(monkeypatch)
    attacker = http.get("/api/v1/auth/google/login").cookies[auth.STATE_COOKIE]
    http.cookies.clear()  # the victim's browser
    response = http.get("/api/v1/auth/google/callback", params={"code": "attackers-code", "state": attacker})
    assert response.headers["location"] == "/login?error=expired"
    assert redis.taken == [] and f"oauth:{attacker}" in redis.values  # never looked up or used

    http.cookies.set(auth.STATE_COOKIE, "some-other-state", path=auth.STATE_COOKIE_PATH)
    response = http.get("/api/v1/auth/google/callback", params={"code": "attackers-code", "state": attacker})
    assert response.headers["location"] == "/login?error=expired" and redis.taken == []


def test_the_callback_uses_its_own_state_once_and_clears_the_cookie(monkeypatch) -> None:
    http, redis = google_client(monkeypatch)
    state = http.get("/api/v1/auth/google/login").cookies[auth.STATE_COOKIE]
    redis.values.clear()  # expired in Redis: the flow stops before talking to Google
    response = http.get("/api/v1/auth/google/callback", params={"code": "c", "state": state})
    assert redis.taken == [f"oauth:{state}"] and response.headers["location"] == "/login?error=expired"
    assert f'{auth.STATE_COOKIE}=""' in response.headers["set-cookie"] and "max-age=0" in response.headers["set-cookie"].lower()
