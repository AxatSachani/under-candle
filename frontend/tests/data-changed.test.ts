import assert from "node:assert/strict";
import { test } from "node:test";
import { changeTouchesWindow, isDataChanged } from "../app/components/footprint-data.ts";

const change = { type: "data_changed" as const, exchange: "BINANCE_USDM", symbol: "BTCUSDT", start: "2026-11-09T10:19:20+00:00", end: "2026-11-09T10:21:32+00:00", reason: "backfill" };

test("data_changed announcements are recognised and malformed ones ignored", () => {
  assert.equal(isDataChanged(change), true);
  assert.equal(isDataChanged({ ...change, type: "trade" }), false);
  assert.equal(isDataChanged({ ...change, end: "not a time" }), false);
  assert.equal(isDataChanged({ ...change, symbol: 7 }), false);
  assert.equal(isDataChanged(null), false);
});

test("a chart reloads only when the changed span reaches into its window", () => {
  const end = Date.parse(change.end);
  assert.equal(changeTouchesWindow(change, end - 60_000), true); // window started before the change ended
  assert.equal(changeTouchesWindow(change, end), true); // touches its first moment
  assert.equal(changeTouchesWindow(change, end + 1), false); // the window starts after the changed span
});
