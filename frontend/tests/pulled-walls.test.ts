import assert from "node:assert/strict";
import { test } from "node:test";
import { addPulledWalls, mergePulledWalls, parseLivePulledWall, parsePulledWalls, pulledWallLines, type PulledWall } from "../app/components/pulled-walls.ts";

const item = (event_time: string, side = "bid", extra: Record<string, unknown> = {}) => ({
  event_time, side, row_price: "74980", row_size: "1", size_before: "20", size_after: "0.5", rested_ms: 12500,
  distance_bps: 3.33, formed_distance_bps: 6.66, traded: "0.1", mid_price: "75005.5", rules: "1", ...extra,
});

test("pulled walls: the endpoint is parsed, zone-less times read as UTC, malformed entries dropped", () => {
  const parsed = parsePulledWalls({
    range: { start: "2026-11-09T11:00:00+00:00" }, coverage: "evidence",
    pulled_walls: [item("2026-11-09T11:58:30"), item("2026-11-09T11:30:00+00:00", "ask"), item("bad"), item("2026-11-09T11:59:00Z", "middle"), item("2026-11-09T11:59:00Z", "bid", { size_before: "x" })],
  });
  assert.deepEqual(parsed?.walls.map((wall) => [wall.time, wall.side]), [[Date.UTC(2026, 10, 9, 11, 30), "ask"], [Date.UTC(2026, 10, 9, 11, 58, 30), "bid"]]);
  const { rowPrice, rowSize, sizeBefore, sizeAfter, restedMs, traded, mid } = parsed!.walls[0];
  assert.deepEqual({ rowPrice, rowSize, sizeBefore, sizeAfter, restedMs, traded, mid }, { rowPrice: 74980, rowSize: 1, sizeBefore: 20, sizeAfter: 0.5, restedMs: 12500, traded: 0.1, mid: 75005.5 });
  assert.equal(parsed?.start, Date.UTC(2026, 10, 9, 11));
  assert.equal(parsePulledWalls({ bars: [] }), null);
});

test("pulled walls: a live pull: message is read only when it is one", () => {
  const live = parseLivePulledWall({ type: "pulled_wall", exchange: "BINANCE_USDM", symbol: "BTCUSDT", ...item("2026-11-09T11:58:30+00:00") });
  assert.equal(live?.symbol, "BTCUSDT");
  assert.equal(live?.sizeBefore, 20);
  assert.equal(parseLivePulledWall({ type: "liquidation", exchange: "BINANCE_USDM", symbol: "BTCUSDT", ...item("2026-11-09T11:58:30+00:00") }), null);
});

test("pulled walls: a newer read of the window's end is merged and walls that slid out are dropped", () => {
  const wall = (time: number) => ({ time }) as PulledWall;
  const merged = mergePulledWalls({ walls: [wall(10), wall(50), wall(90)], coverage: "c", start: 0 }, { walls: [wall(85), wall(95)], coverage: "", start: 80 }, 20);
  assert.deepEqual(merged.walls.map((entry) => entry.time), [50, 85, 95]);
  assert.equal(merged.coverage, "c");
  assert.deepEqual(addPulledWalls(merged, [wall(70)]).walls.map((entry) => entry.time), [50, 70, 85, 95]);
});

test("pulled walls: the tooltip states the evidence", () => {
  const [wall] = parsePulledWalls({ pulled_walls: [item("2026-11-09T11:58:30Z")] })!.walls;
  const lines = pulledWallLines(wall, "BTC", (value) => value.toLocaleString("en-US"), (value) => String(value));
  assert.equal(lines[0], "Bid wall pulled: 20 → 0.5 BTC at 74,980–74,981");
  assert.match(lines[1], /rested 13 s · 6\.7 → 3\.3 bps/);
  assert.match(lines[2], /0\.1 BTC \(0\.5% of what left\)/);
});
