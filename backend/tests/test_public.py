from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import public


class FakePool:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    async def execute(self, query: str, *args) -> str:
        self.calls.append((query.split()[2], *args))
        return "INSERT 0 1"


class FakeRedis:
    def __init__(self) -> None:
        self.counts: dict[str, int] = {}

    async def incr(self, key: str) -> int:
        self.counts[key] = self.counts.get(key, 0) + 1
        return self.counts[key]

    async def expire(self, key: str, seconds: int) -> None:
        return None


def client() -> tuple[TestClient, FakePool]:
    app = FastAPI()
    app.include_router(public.router)
    app.state.pg = FakePool()
    app.state.redis = FakeRedis()
    return TestClient(app), app.state.pg


def test_newsletter_stores_a_valid_address_once_per_reply() -> None:
    http, pool = client()
    response = http.post("/api/v1/public/newsletter", json={"email": " Trader@Example.com ", "source": "footer"})
    assert response.status_code == 202 and response.json() == {"status": "subscribed"}
    assert pool.calls == [("newsletter_subscribers", "trader@example.com", "Trader@Example.com", "footer")]


def test_invalid_email_is_rejected_with_a_readable_message() -> None:
    http, pool = client()
    response = http.post("/api/v1/public/newsletter", json={"email": "not-an-email"})
    assert response.status_code == 422 and response.json()["detail"] == "enter a valid email address"
    assert pool.calls == []


def test_honeypot_submissions_get_the_normal_reply_and_store_nothing() -> None:
    http, pool = client()
    assert http.post("/api/v1/public/newsletter", json={"email": "bot@example.com", "website": "http://spam"}).status_code == 202
    assert http.post("/api/v1/public/contact", json={"name": "Bot", "email": "bot@example.com", "message": "buy cheap followers now", "website": "x"}).status_code == 202
    assert pool.calls == []


def test_contact_message_is_stored_trimmed() -> None:
    http, pool = client()
    response = http.post("/api/v1/public/contact", json={
        "name": " Ada ", "email": "ada@example.com", "company": "Desk", "topic": "sales", "message": "  Interested in a team plan.  ",
    })
    assert response.status_code == 202 and response.json() == {"status": "received"}
    assert pool.calls == [("contact_messages", "Ada", "ada@example.com", "Desk", "sales", "Interested in a team plan.")]


def test_contact_rejects_unknown_topics_and_short_messages() -> None:
    http, _ = client()
    assert http.post("/api/v1/public/contact", json={"name": "A", "email": "a@b.co", "topic": "hacking", "message": "long enough message"}).status_code == 422
    assert http.post("/api/v1/public/contact", json={"name": "A", "email": "a@b.co", "message": "   short   "}).status_code == 422


def test_submissions_are_limited_per_client_per_hour() -> None:
    http, _ = client()
    codes = [http.post("/api/v1/public/newsletter", json={"email": f"t{index}@example.com"}).status_code for index in range(public.SUBMISSIONS_PER_HOUR + 1)]
    assert codes[:-1] == [202] * public.SUBMISSIONS_PER_HOUR
    assert codes[-1] == 429
