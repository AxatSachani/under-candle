from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import account
from app.auth import User, require_user
from app.markets import DEFAULT_EXCHANGE, DEFAULT_SYMBOL

USER = User("00000000-0000-0000-0000-000000000001", "trader@example.com", "Trader", None, "user")
BASE = f"/api/v1/me/drawings/{DEFAULT_EXCHANGE}/{DEFAULT_SYMBOL}"


class FakePool:
    """user_drawings as a dict keyed by (user, exchange, symbol)."""

    def __init__(self) -> None:
        self.rows: dict[tuple, list] = {}

    async def fetchrow(self, query: str, *args):
        drawings = self.rows.get(args)
        return None if drawings is None else {"drawings": drawings, "updated_at": datetime(2026, 11, 9, tzinfo=timezone.utc)}

    async def fetchval(self, query: str, user_id, exchange, symbol, drawings):
        self.rows[(user_id, exchange, symbol)] = drawings
        return datetime(2026, 11, 9, tzinfo=timezone.utc)


def client() -> tuple[TestClient, FakePool]:
    app = FastAPI()
    app.include_router(account.router)
    app.state.pg = FakePool()
    app.dependency_overrides[require_user] = lambda: USER
    return TestClient(app, raise_server_exceptions=False), app.state.pg


HLINE = {"id": "a1", "kind": "hline", "points": [{"time": 1_762_000_000_000, "price": 101_250.5}]}
TREND = {"id": "b2", "kind": "trend", "points": [{"time": 1_762_000_000_000, "price": 100_000}, {"time": 1_762_000_600_000, "price": 101_000}]}


def test_drawings_are_saved_per_user_and_market_and_read_back() -> None:
    http, pool = client()
    assert http.get(BASE).json() == {"drawings": [], "updated_at": None}
    response = http.put(BASE, json={"drawings": [HLINE, TREND]})
    assert response.status_code == 200
    # A range profile is two points, like a trend line.
    assert http.put(BASE, json={"drawings": [HLINE, TREND, {**TREND, "id": "p3", "kind": "profile"}]}).status_code == 200
    assert http.put(BASE, json={"drawings": [{**HLINE, "id": "p4", "kind": "profile"}]}).status_code == 422
    http.put(BASE, json={"drawings": [HLINE, TREND]})
    assert list(pool.rows) == [(USER.id, DEFAULT_EXCHANGE, DEFAULT_SYMBOL)]
    body = http.get(BASE).json()
    assert [drawing["id"] for drawing in body["drawings"]] == ["a1", "b2"]
    assert body["drawings"][1]["points"][1] == {"time": 1_762_000_600_000, "price": 101_000.0}
    # The symbol is matched like the rest of the API (case-insensitive), stored canonically.
    http.put(f"/api/v1/me/drawings/{DEFAULT_EXCHANGE}/{DEFAULT_SYMBOL.lower()}", json={"drawings": []})
    assert pool.rows[(USER.id, DEFAULT_EXCHANGE, DEFAULT_SYMBOL)] == []


def test_unknown_markets_and_malformed_drawings_are_rejected() -> None:
    http, pool = client()
    assert http.get(f"/api/v1/me/drawings/{DEFAULT_EXCHANGE}/NOPEUSDT").status_code == 404
    bad = [
        {**HLINE, "points": HLINE["points"] * 2},  # a horizontal line has one point
        {**TREND, "points": TREND["points"][:1]},  # a trend line has two
        {**HLINE, "kind": "circle"},
        {**HLINE, "id": "../x"},
        {**HLINE, "points": [{"time": 1, "price": -5}]},
        {**HLINE, "points": [{"time": 10**15, "price": 5}]},
        {**HLINE, "note": "extra fields are refused"},
    ]
    for drawing in bad:
        assert http.put(BASE, json={"drawings": [drawing]}).status_code == 422, drawing
    assert http.put(BASE, json={"drawings": [HLINE, HLINE]}).status_code == 422  # duplicate ids
    many = [{**HLINE, "id": f"d{index}"} for index in range(account.MAX_DRAWINGS + 1)]
    assert http.put(BASE, json={"drawings": many}).status_code == 422
    # Python's JSON parser accepts NaN; it is refused (FastAPI cannot echo NaN in its 422 body,
    # so this one comes back as an error status without detail).
    response = http.put(BASE, content=b'{"drawings":[{"id":"n","kind":"hline","points":[{"time":1,"price":NaN}]}]}', headers={"content-type": "application/json"})
    assert response.status_code >= 400
    assert pool.rows == {}
