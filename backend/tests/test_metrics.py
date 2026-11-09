import asyncio

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import live, metrics
from app.auth import User, is_admin
from app.config import settings


def test_requests_are_counted_by_route_template_with_server_errors_and_latency(monkeypatch) -> None:
    fresh = metrics.Metrics()
    monkeypatch.setattr(metrics, "METRICS", fresh)
    app = FastAPI()

    @app.get("/items/{item_id}")
    async def item(item_id: int) -> dict:
        if item_id == 0:
            raise HTTPException(status_code=500, detail="boom")
        return {"id": item_id}

    app.add_middleware(metrics.RequestMetrics)
    http = TestClient(app, raise_server_exceptions=False)
    for item_id in (1, 2, 0):
        http.get(f"/items/{item_id}")
    http.get("/nowhere")
    assert fresh.requests == {"/items/{item_id}": 3, "(no route)": 1}
    assert fresh.errors == {"/items/{item_id}": 1}
    assert len(fresh.durations["/items/{item_id}"]) == 3 and fresh.in_flight == 0


def test_snapshot_rates_are_per_second_since_the_previous_snapshot(monkeypatch) -> None:
    fresh = metrics.Metrics()
    clock = iter([1000.0, 1010.0])
    monkeypatch.setattr(metrics.time, "time", lambda: next(clock))
    first = fresh.snapshot()
    assert first["rates"] == {}  # nothing to compare with yet
    for _ in range(50):
        fresh.observe_request("/a", 200, 0.01)
    fresh.observe_request("/a", 503, 0.2)
    for _ in range(20):
        fresh.observe_query(0.5, True)
    second = fresh.snapshot()
    assert second["rates"]["requests_per_s"] == 5.1 and second["rates"]["errors_per_s"] == 0.1
    assert second["rates"]["queries_per_s"] == 2.0 and second["rates"]["query_load"] == 1.0
    assert second["http"]["routes"]["/a"]["count"] == 51 and second["http"]["routes"]["/a"]["p50_ms"] == 10.0


def test_identical_live_requests_count_as_one_computation_and_shared_hits(monkeypatch) -> None:
    fresh = metrics.Metrics()
    monkeypatch.setattr(live, "METRICS", fresh)
    live._shared.clear()
    calls = 0

    async def compute() -> int:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.01)
        return 7

    async def run() -> list[int]:
        return await asyncio.gather(*(live.shared_result(("k",), compute) for _ in range(5)))

    assert asyncio.run(run()) == [7] * 5
    assert calls == 1 and fresh.shared_misses == 1 and fresh.shared_hits == 4


def test_admins_are_role_admin_or_listed_in_admin_emails(monkeypatch) -> None:
    user = User("1", "Trader@Example.com", "Trader", "", "user")
    assert not is_admin(user)
    assert is_admin(User("2", "x@example.com", "X", "", "admin"))
    monkeypatch.setattr(settings, "admin_emails", " ops@example.com, trader@example.com ")
    assert is_admin(user)
