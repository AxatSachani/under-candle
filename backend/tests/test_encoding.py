import json
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import orjson
from fastapi import APIRouter, FastAPI
from fastapi.encoders import jsonable_encoder
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.encoding import EncodedJSONRoute, fast_json


def fastapi_json(content):
    """What FastAPI sent before: jsonable_encoder, then the standard library."""
    return json.loads(json.dumps(jsonable_encoder(content)))


class Point(BaseModel):
    time: datetime
    price: Decimal


def test_fast_json_matches_fastapi_for_every_value_type_the_api_returns() -> None:
    moment = datetime(2026, 11, 9, 6, 0, 0, 123456, tzinfo=timezone.utc)
    content = {
        "whole": Decimal("74440"), "fraction": Decimal("74440.3"), "tiny": Decimal("0.00000001"), "negative": Decimal("-2.5"),
        "aware": moment, "naive": datetime(2026, 1, 1, 12), "day": date(2026, 11, 9), "plus_two": moment.astimezone(timezone(timedelta(hours=2))),
        "tuple": (1, Decimal("2.5"), "x"), "nested": [{"price": "100", "flags": [True, False, None]}], "float": 0.1 + 0.2, "small": 1e-07,
        "model": Point(time=moment, price=Decimal("1.5")), "int_keys": {1: "a", 2: "b"}, "unicode": "Δ ±1σ",
    }
    assert orjson.loads(fast_json(content)) == fastapi_json(content)


def test_a_real_footprint_result_encodes_identically(monkeypatch) -> None:
    import asyncio

    from tests.test_api import test_footprint_response_serializes_decimals_and_calculation_flags as build

    captured = {}
    import app.api as api

    original = api.footprint

    async def capture(**kwargs):
        captured["result"] = await original(**kwargs)
        return captured["result"]

    monkeypatch.setattr(api, "footprint", capture)
    build(monkeypatch)
    result = captured["result"]
    assert result["bars"] and orjson.loads(fast_json(result)) == fastapi_json(result)
    assert asyncio  # the builder runs its own event loop


def test_routes_return_orjson_with_their_status_and_pass_responses_through() -> None:
    router = APIRouter(route_class=EncodedJSONRoute)

    @router.get("/items/{item_id}")
    async def item(item_id: int) -> dict[str, object]:
        return {"id": item_id, "price": Decimal("1.50"), "at": datetime(2026, 1, 1, tzinfo=timezone.utc)}

    @router.post("/items", status_code=201)
    async def create() -> dict[str, object]:
        return {"created": True}

    @router.delete("/items/{item_id}", status_code=204)
    async def delete(item_id: int) -> None:
        return None

    @router.get("/sync")
    def sync() -> list[int]:
        return [1, 2, 3]

    app = FastAPI()
    app.include_router(router)
    http = TestClient(app)
    response = http.get("/items/7")
    assert response.status_code == 200 and response.headers["content-type"] == "application/json"
    assert response.json() == {"id": 7, "price": 1.5, "at": "2026-01-01T00:00:00+00:00"}
    assert http.post("/items").status_code == 201
    assert http.delete("/items/3").status_code == 204
    assert http.get("/sync").json() == [1, 2, 3]
    # Validation of parameters still happens before the endpoint runs.
    assert http.get("/items/not-a-number").status_code == 422
