from datetime import datetime, timedelta, timezone
from decimal import Decimal

from fastapi import FastAPI
from fastapi.testclient import TestClient

import app.profile_api as profile_api
from app.auth import User, require_user
from app.footprint import PriceLevel

U = 100_000_000
START = datetime(2026, 11, 9, 12, 0, tzinfo=timezone.utc)


def http(monkeypatch, levels, seen=None) -> TestClient:
    def query(**kwargs):
        if seen is not None:
            seen.append(kwargs)
        return levels
    monkeypatch.setattr(profile_api, "query_price_profile", query)
    app = FastAPI()
    app.include_router(profile_api.router)
    app.dependency_overrides[require_user] = lambda: User("1", "a@b.c", "A", "", "user")
    return TestClient(app)


def test_a_range_profile_has_its_poc_value_area_and_delta(monkeypatch) -> None:
    levels = [  # $10 rows; most volume at 74,520
        PriceLevel(74_500 * U, Decimal("1"), Decimal("2")),
        PriceLevel(74_510 * U, Decimal("4"), Decimal("3")),
        PriceLevel(74_520 * U, Decimal("9"), Decimal("12")),
        PriceLevel(74_530 * U, Decimal("2"), Decimal("5")),
        PriceLevel(74_540 * U, Decimal("0.5"), Decimal("0.5")),
    ]
    seen: list[dict] = []
    body = http(monkeypatch, levels, seen).get("/api/v1/profile", params={"start": START.isoformat(), "end": (START + timedelta(hours=2)).isoformat(), "aggregation": "10"}).json()
    assert seen[0]["aggregation_units"] == 10 * U and seen[0]["start"] == START and seen[0]["end"] == START + timedelta(hours=2)
    assert (body["poc"], body["volume"], body["delta"], body["complete"]) == ("74520", "39", "6", True)
    # 70% of 39 = 27.3: the POC row (21) plus one neighbour (7; on a tie the lower row first) is 28.
    assert (body["val"], body["vah"]) == ("74510", "74520")
    assert [row["price"] for row in body["rows"]] == ["74500", "74510", "74520", "74530", "74540"]
    assert body["rows"][2]["is_poc"] is True and body["rows"][2]["delta"] == "3"


def test_a_range_reaching_into_the_future_is_read_up_to_now_and_marked_incomplete(monkeypatch) -> None:
    seen: list[dict] = []
    now = datetime.now(timezone.utc)
    body = http(monkeypatch, [PriceLevel(74_500 * U, Decimal("1"), Decimal("1"))], seen).get(
        "/api/v1/profile", params={"start": (now - timedelta(hours=1)).isoformat(), "end": (now + timedelta(hours=1)).isoformat()},
    ).json()
    assert body["complete"] is False and seen[0]["end"] <= datetime.now(timezone.utc)


def test_bad_ranges_and_too_many_rows_are_refused(monkeypatch) -> None:
    client = http(monkeypatch, [PriceLevel(index * U, Decimal("1"), Decimal("0")) for index in range(profile_api.MAX_ROWS + 1)])
    get = lambda **params: client.get("/api/v1/profile", params={"start": START.isoformat(), "end": (START + timedelta(hours=1)).isoformat(), **params})  # noqa: E731
    assert get(end=START.isoformat()).status_code == 422  # empty range
    assert get(end=(START + timedelta(days=32)).isoformat()).status_code == 422  # longer than 31 days
    assert get(aggregation="0.03").status_code == 422  # not a row size this market offers
    assert get(value_area_percent="1.5").status_code == 422
    assert get(symbol="NOPEUSDT").status_code == 422
    future = datetime.now(timezone.utc) + timedelta(hours=1)
    assert get(start=future.isoformat(), end=(future + timedelta(hours=1)).isoformat()).status_code == 422
    response = get()
    assert response.status_code == 422 and "larger rows" in response.json()["detail"]
