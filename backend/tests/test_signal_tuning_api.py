"""The tuning reaches every place signals are computed: the chart and research endpoints."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal

from fastapi import FastAPI
from fastapi.testclient import TestClient

import app.api as api
import app.research_api as research_api
from app.auth import User, require_user
from tests.test_signals import T0, bar, history


def absorption_bars():
    return history() + [bar(6, [(100, "30", "2"), (101, "1", "1"), (102, "1", "1"), (103, "1", "1"), (104, "1", "1")], open_=102, close=104)]


def client(monkeypatch, seen: list) -> TestClient:
    async def load(**kwargs):
        seen.append(kwargs["parameters"])
        return absorption_bars()
    monkeypatch.setattr(api, "load_signal_bars", load)
    monkeypatch.setattr(api, "query_heatmap_best", lambda **_: ({}, [], None, None))
    monkeypatch.setattr(api, "query_data_gaps", lambda **_: [])
    app = FastAPI()
    app.include_router(api.router)
    app.include_router(research_api.router)
    app.dependency_overrides[require_user] = lambda: User("1", "a@b.c", "A", "", "user")
    return TestClient(app)


WINDOW = {"interval": "1m", "aggregation": "1", "start": T0.isoformat(), "end": (T0 + timedelta(minutes=7)).isoformat()}


def test_the_chart_signals_follow_the_tuning(monkeypatch) -> None:
    seen: list = []
    http = client(monkeypatch, seen)
    default = http.get("/api/v1/signals", params=WINDOW).json()
    assert default["tuning"] == "" and [s["kind"] for s in default["signals"]] == ["absorption"]
    tuned = http.get("/api/v1/signals", params={**WINDOW, "tuning": "absorption_volume_ratio=4.5, cooldown_bars=3"}).json()
    assert tuned["tuning"] == "absorption_volume_ratio=4.5" and tuned["signals"] == []
    assert tuned["parameters"]["absorption_volume_ratio"] == "4.5"
    assert seen[-1].absorption_volume_ratio == Decimal("4.5")
    assert http.get("/api/v1/signals", params={**WINDOW, "tuning": "absorption_volume_ratio=40"}).status_code == 422
    settings = http.get("/api/v1/signals/settings").json()["settings"]
    assert "absorption_volume_ratio" in {item["name"] for item in settings}


def test_research_uses_the_same_tuning(monkeypatch) -> None:
    seen: list = []
    http = client(monkeypatch, seen)
    # Research ranges end before now; the fixture bars are in 2026-01.
    stats = http.get("/api/v1/research/signal-stats", params={**WINDOW, "tuning": "absorption_dominance=0.8"}).json()
    assert stats["tuning"] == "absorption_dominance=0.8" and seen[-1].absorption_dominance == Decimal("0.8")
    assert http.get("/api/v1/research/signal-stats", params={**WINDOW, "tuning": "nope=1"}).status_code == 422
    body = {"interval": "1m", "aggregation": "1", "start": WINDOW["start"], "end": WINDOW["end"], "tuning": "trapped_confirm_bars=9"}
    assert http.post("/api/v1/research/backtest", json=body).status_code == 422  # out of range, refused before loading
    assert seen[-1].absorption_dominance == Decimal("0.8")  # nothing was loaded for the refused request
