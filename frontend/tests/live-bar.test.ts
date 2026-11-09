import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  addTrade,
  decimalUnits,
  isoSeconds,
  liveBarFromSnapshot,
  liveBarToFootprint,
  liveTrade,
  nextLiveBar,
  sameCandle,
  unitsString,
  type LiveSnapshot,
} from "../app/components/live-bar.ts";

type Case = {
  step: string;
  ratio: string;
  stacked: number;
  value_area: string;
  trades: { price: string; quantity: string; buy: boolean }[];
  expected: { rows: unknown[]; poc: string | null; vah: string | null; val: string | null; volume: string; delta: string };
};

const START = Date.parse("2026-01-01T00:00:00Z");

function snapshot(overrides: Partial<LiveSnapshot> = {}, calculation: Partial<LiveSnapshot["calculation"]> = {}): LiveSnapshot {
  return {
    bar: { time: "2026-01-01T00:00:00+00:00", open: null, high: null, low: null, close: null, trades: 0, rows: [], volume: "0", delta: "0", poc: null, vah: null, val: null, session_start: "2026-01-01T00:00:00+00:00" },
    bar_end: "2026-01-01T00:05:00+00:00",
    last_trade_id: null,
    session: { delta_before: "0", moments: [0, 0, 0] },
    calculation: { imbalance_ratio: "3", stacked_minimum: 3, value_area_percent: "0.70", ...calculation },
    ...overrides,
  };
}

const trade = (id: number, price: string, quantity: string, side: "BUY" | "SELL", offsetMs = 1000) =>
  liveTrade({ id, event_time: new Date(START + offsetMs).toISOString(), price, quantity, aggressor_side: side })!;

test("decimal strings convert to exact units and back like Python's Decimal.normalize()", () => {
  assert.equal(decimalUnits("101234.5"), 10_123_450_000_000);
  assert.equal(decimalUnits("0.00000001"), 1);
  assert.equal(decimalUnits("-3.2"), -320_000_000);
  assert.throws(() => decimalUnits("1.123456789"));
  assert.equal(unitsString(10_123_450_000_000), "101234.5");
  assert.equal(unitsString(1_000_000_000), "10");
  assert.equal(unitsString(-320_000_000), "-3.2");
  assert.equal(unitsString(0), "0");
  assert.equal(isoSeconds(START + 300_000), "2026-01-01T00:05:00+00:00");
});

test("rows, imbalances, stacks, POC and value area match backend/app/footprint.py exactly", () => {
  const cases = JSON.parse(readFileSync(new URL("./fixtures/live-bar.json", import.meta.url), "utf8")) as Case[];
  assert.ok(cases.length >= 6);
  for (const item of cases) {
    const bar = liveBarFromSnapshot(snapshot({}, { imbalance_ratio: item.ratio, stacked_minimum: item.stacked, value_area_percent: item.value_area }), decimalUnits(item.step));
    item.trades.forEach((entry, index) => assert.ok(addTrade(bar, trade(index + 1, entry.price, entry.quantity, entry.buy ? "BUY" : "SELL"))));
    const built = liveBarToFootprint(bar);
    assert.deepEqual(built.rows, item.expected.rows, `rows for step ${item.step}`);
    assert.deepEqual([built.poc, built.vah, built.val, built.volume, built.delta], [item.expected.poc, item.expected.vah, item.expected.val, item.expected.volume, item.expected.delta]);
  }
});

test("trades the snapshot already counts, or outside the bar, are not added again", () => {
  const seeded = snapshot({
    last_trade_id: 100,
    bar: { ...snapshot().bar, open: "100", high: "101", low: "100", close: "101", trades: 2, rows: [{ price: "100", bid: "1", ask: "0", delta: "-1", volume: "1", buy_imbalance: false, sell_imbalance: false, buy_stacked: false, sell_stacked: false, is_poc: true }, { price: "101", bid: "0", ask: "2", delta: "2", volume: "2", buy_imbalance: false, sell_imbalance: false, buy_stacked: false, sell_stacked: false, is_poc: false }], volume: "3", delta: "1" },
    session: { delta_before: "-4", moments: [3, 302, 30402] },
  });
  const bar = liveBarFromSnapshot(seeded, decimalUnits("1"));
  assert.equal(addTrade(bar, trade(99, "101.5", "5", "BUY")), false); // already in the snapshot
  assert.equal(addTrade(bar, trade(100, "101.5", "5", "BUY")), false);
  assert.equal(addTrade(bar, trade(101, "99.9", "1", "SELL", 300_000)), false); // after the bar's end
  assert.equal(addTrade(bar, trade(101, "102.3", "0.5", "BUY")), true);
  assert.equal(addTrade(bar, trade(101, "102.3", "0.5", "BUY")), false); // a repeat
  const built = liveBarToFootprint(bar);
  assert.deepEqual(built.rows.map((row) => [row.price, row.bid, row.ask]), [["100", "1", "0"], ["101", "0", "2"], ["102", "0", "0.5"]]);
  assert.deepEqual([built.open, built.high, built.low, built.close, built.trades], ["100", "102.3", "100", "102.3", 3]);
  // Session CVD = delta before the bar (-4) + the bar's delta (2.5 - 1).
  assert.equal(built.session_cvd, "-2.5");
  // VWAP continues from the snapshot's moments: (302 + 51.15) / 3.5.
  assert.equal(built.vwap, (353.15 / 3.5).toFixed(2));
});

test("the next bar continues the session's CVD and VWAP, and a new session starts from zero", () => {
  const bar = liveBarFromSnapshot(snapshot({ session: { delta_before: "2", moments: [1, 100, 10000] } }), decimalUnits("1"));
  addTrade(bar, trade(1, "100", "3", "BUY"));
  const next = nextLiveBar(bar, START + 300_000, "2026-01-01T00:00:00+00:00");
  assert.equal(next.time, "2026-01-01T00:05:00+00:00");
  assert.equal(next.end, START + 600_000);
  assert.ok(addTrade(next, trade(2, "100", "1", "SELL", 301_000)));
  // 2 before the first bar + 3 in it − 1 in this one.
  assert.equal(liveBarToFootprint(next).session_cvd, "4");
  const fresh = nextLiveBar(bar, START + 86_400_000, "2026-01-02T00:00:00+00:00");
  assert.equal(liveBarToFootprint(fresh).session_cvd, "0");
  assert.deepEqual(fresh.moments, [0, 0, 0]);
});

test("a candle built from the stream and one rebuilt from a newer snapshot compare equal when they hold the same trades", () => {
  const streamed = liveBarFromSnapshot(snapshot(), decimalUnits("1"));
  addTrade(streamed, trade(1, "100.4", "0.5", "BUY"));
  addTrade(streamed, trade(2, "101.2", "0.25", "SELL"));
  const rebuilt = liveBarFromSnapshot(snapshot({ last_trade_id: 1, bar: liveBarToFootprint((() => {
    const first = liveBarFromSnapshot(snapshot(), decimalUnits("1"));
    addTrade(first, trade(1, "100.4", "0.5", "BUY"));
    return first;
  })()), session: { delta_before: "0", moments: [0.5, 50.2, 0.5 * 100.4 * 100.4] } }), decimalUnits("1"));
  addTrade(rebuilt, trade(2, "101.2", "0.25", "SELL"));
  assert.equal(sameCandle(liveBarToFootprint(streamed), liveBarToFootprint(rebuilt)), true);
  addTrade(rebuilt, trade(3, "99", "1", "SELL"));
  assert.equal(sameCandle(liveBarToFootprint(streamed), liveBarToFootprint(rebuilt)), false);
});
