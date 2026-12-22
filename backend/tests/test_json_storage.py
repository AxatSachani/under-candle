"""User-supplied JSON is stored with the standard library, not orjson (see app/db.encode_json)."""

import json
import math

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import account, db
from app.auth import User, require_user

USER = User("00000000-0000-0000-0000-000000000001", "trader@example.com", "Trader", None, "user")


def test_encode_json_is_compact_utf8_and_round_trips() -> None:
    document = {"layers": ["heatmap", "vwap"], "rows": [10, 2.5, None, True], "note": "größe ✓", "nested": [[1, [2, "x"]]]}
    text = db.encode_json(document)
    assert text == '{"layers":["heatmap","vwap"],"rows":[10,2.5,null,true],"note":"größe ✓","nested":[[1,[2,"x"]]]}'
    assert json.loads(text) == document


@pytest.mark.parametrize("value", [math.nan, math.inf, -math.inf])
def test_encode_json_refuses_numbers_json_cannot_hold(value) -> None:
    with pytest.raises(ValueError):
        db.encode_json({"x": [value]})
    with pytest.raises(HTTPException) as refused:
        account._json_size({"x": value})
    assert refused.value.status_code == 422


def test_settings_size_is_measured_in_stored_bytes() -> None:
    assert account._json_size({"a": "é"}) == len('{"a":"é"}'.encode())


class FakePool:
    async def fetchval(self, query: str, user_id, settings):
        from datetime import datetime, timezone

        return datetime(2026, 12, 22, tzinfo=timezone.utc)


def test_settings_with_nan_get_a_readable_422() -> None:
    app = FastAPI()
    app.include_router(account.router)
    app.state.pg = FakePool()
    app.dependency_overrides[require_user] = lambda: USER
    http = TestClient(app, raise_server_exceptions=False)
    # Python's JSON parser (used for request bodies) accepts the non-standard NaN literal.
    response = http.put("/api/v1/me/settings", content='{"brightness": NaN}', headers={"content-type": "application/json"})
    assert response.status_code == 422 and response.json()["detail"] == "numbers must be finite"
    assert http.put("/api/v1/me/settings", json={"brightness": 0.8}).status_code == 200
