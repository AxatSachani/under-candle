import assert from "node:assert/strict";
import { test } from "node:test";
import { advanceClock, barsSince, isAlertEvent, isMarketList, replayRange } from "../app/components/footprint-data.ts";

const at = (iso: string) => Date.parse(iso);

test("replay range ends at the clock and includes the forming bar", () => {
  assert.deepEqual(replayRange(at("2026-01-01T12:07:30.900Z"), 300, 3), {
    start: "2026-01-01T11:55:00.000Z",
    end: "2026-01-01T12:07:30.000Z",
  });
  // Exactly on a boundary: the new bar has no trades yet, so the last bar is the one that just closed.
  assert.deepEqual(replayRange(at("2026-01-01T12:05:00.000Z"), 300, 2), {
    start: "2026-01-01T11:55:00.000Z",
    end: "2026-01-01T12:05:00.000Z",
  });
});

test("replay clock advances by speed and stops at the limit", () => {
  assert.equal(advanceClock(1_000, 500, 60, 1_000_000), 31_000);
  assert.equal(advanceClock(1_000, 500, 60, 20_000), 20_000);
});

test("replay fetch covers every bar touched since the previous frame", () => {
  const minute = 60;
  assert.equal(barsSince(at("2026-01-01T12:00:10Z"), at("2026-01-01T12:00:40Z"), minute), 2);
  // 150 s at 300x in half a second crosses three bar boundaries.
  assert.equal(barsSince(at("2026-01-01T12:00:10Z"), at("2026-01-01T12:02:40Z"), minute), 3);
  assert.equal(barsSince(at("2026-01-01T12:00:50Z"), at("2026-01-01T12:04:00Z"), minute), 4);
});

test("market list and alert event guards", () => {
  assert.equal(isMarketList([]), false);
  assert.equal(isMarketList([{ exchange: "BINANCE_USDM", price_tick: "0.1", display_aggregations: ["1"], display_aggregation_default: "1" }]), true);
  assert.equal(isMarketList([{ exchange: "BINANCE_USDM", price_tick: "0.1", display_aggregations: ["1"], display_aggregation_default: "2" }]), false);
  assert.equal(isAlertEvent({ type: "alert", id: "a", message: "m" }), true);
  assert.equal(isAlertEvent({ type: "trade", id: "a", message: "m" }), false);
});

test("findNakedPocs keeps completed session POCs that no later bar traded through", async () => {
  const { findNakedPocs } = await import("../app/components/footprint-data.ts");
  const profiles = [
    { end: "2026-11-05T00:00:00Z", complete: true, poc: "75000" },
    { end: "2026-11-06T00:00:00Z", complete: true, poc: "76000" },
    { end: "2026-11-07T00:00:00Z", complete: false, poc: "75500" },
  ];
  const bars = [
    { time: "2026-11-05T10:00:00Z", low: "75500", high: "75990" },  // misses 76000-76010 by 10
    { time: "2026-11-06T02:00:00Z", low: "74990", high: "75200" },  // trades through 75000 after its session
  ];
  const naked = findNakedPocs(profiles, bars, 10);
  assert.deepEqual(naked.map((level) => level.price), [76000]);
});
