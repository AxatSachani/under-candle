import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bookRows,
  bookToLadder,
  continuousLadder,
  groupTape,
  mergeGapsForDisplay,
  mergeLargeOrders,
  isSignalList,
  mergeSignals,
  percentile,
  rowIndexOfRawPrice,
  wallThreshold,
  indexHeatmap,
  isBookSnapshot,
  isHeatmapResponse,
  isTapeTrade,
  mergeHeatmap,
  mergeTape,
} from "../app/components/footprint-data.ts";
import type { BookSnapshot, HeatmapResponse, TapeTrade } from "../app/components/footprint-types.ts";

const trade = (time: string, price: string, quantity = "0.001", side: "BUY" | "SELL" = "BUY"): TapeTrade => ({
  event_time: time,
  price,
  quantity,
  aggressor_side: side,
});

test("mergeTape drops live prints already in the REST seed but keeps genuine repeats", () => {
  const seed = [trade("2026-11-05T18:00:02.000Z", "100"), trade("2026-11-05T18:00:01.000Z", "99")];
  const live = [
    trade("2026-11-05T18:00:01.000Z", "99"), // already seeded
    trade("2026-11-05T18:00:02.000Z", "100"), // already seeded
    trade("2026-11-05T18:00:02.000Z", "100"), // identical second print in the same ms: kept
    trade("2026-11-05T18:00:03.000Z", "101"),
  ];
  const tape = mergeTape(seed, live, 10);
  assert.deepEqual(tape.map((item) => item.price), ["101", "100", "100", "99"]);
  assert.equal(mergeTape(seed, live, 2).length, 2);
});

const book: BookSnapshot = {
  type: "book",
  event_time: "2026-11-05T18:00:00.000Z",
  symbol: "BTCUSDT",
  bids: [["100.30", "1"], ["100.20", "2"], ["99.90", "4"]],
  asks: [["100.40", "3"], ["100.90", "0.5"], ["101.10", "6"]],
};

test("bookToLadder groups levels into floor rows, highest price first", () => {
  const rows = bookToLadder(book, 0.5, 50);
  assert.deepEqual(
    rows.map((row) => [row.price, row.bid, row.ask]),
    [[101, 0, 6], [100.5, 0, 0.5], [100, 3, 3], [99.5, 4, 0]],
  );
  const tick = bookToLadder(book, 0.1, 50);
  assert.equal(tick.length, 6);
  assert.equal(tick[0].price.toFixed(1), "101.1");
});

test("bookToLadder caps rows around the touch", () => {
  const rows = bookToLadder(book, 0.1, 2);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.bid === 1), "best bid row is kept");
});

const heatmap = (times: string[], cells: HeatmapResponse["cells"]): HeatmapResponse => ({
  interval: "1m",
  display_aggregation: "1",
  slice_seconds: 30,
  slices: times.map((time) => ({ time, snapshots: 150 })),
  cells,
});

test("indexHeatmap places slices inside their candle and tracks the max", () => {
  const response = heatmap(
    ["2026-11-05T18:00:00+00:00", "2026-11-05T18:00:30+00:00", "2026-11-05T18:01:00+00:00"],
    [[0, "100", "1.5", "0"], [1, "101", "0", "4"], [2, "100", "2", "1"]],
  );
  const indexed = indexHeatmap(response, 1, 60);
  assert.equal(indexed.slicesPerCandle, 2);
  const first = indexed.candles.get(Date.parse("2026-11-05T18:00:00Z"));
  assert.equal(first?.[0].get(100)?.bid, 1.5);
  assert.equal(first?.[1].get(101)?.ask, 4);
  assert.equal(indexed.max, 4);
});

test("mergeHeatmap replaces live slices and keeps history", () => {
  const history = heatmap(["2026-11-05T18:00:00+00:00", "2026-11-05T18:00:30+00:00"], [[0, "100", "1", "0"], [1, "100", "2", "0"]]);
  const live = heatmap(["2026-11-05T18:00:30+00:00", "2026-11-05T18:01:00+00:00"], [[0, "100", "9", "0"], [1, "101", "0", "3"]]);
  const merged = mergeHeatmap(history, live);
  assert.deepEqual(merged.slices.map((slice) => slice.time.slice(11, 19)), ["18:00:00", "18:00:30", "18:01:00"]);
  assert.deepEqual(merged.cells, [[0, "100", "1", "0"], [1, "100", "9", "0"], [2, "101", "0", "3"]]);
});

test("message guards reject malformed payloads", () => {
  assert.equal(isBookSnapshot(book), true);
  assert.equal(isBookSnapshot({ ...book, type: "trade" }), false);
  assert.equal(isTapeTrade(trade("2026-11-05T18:00:00Z", "1")), true);
  assert.equal(isTapeTrade({ price: "1", quantity: "1", event_time: "x", aggressor_side: "HOLD" }), false);
  assert.equal(isHeatmapResponse({ slices: [], cells: [], slice_seconds: 10 }), true);
  assert.equal(isHeatmapResponse({ cells: [] }), false);
});

test("raw book prices map to floor rows consistently with the API", () => {
  assert.equal(rowIndexOfRawPrice(76066.2, 1), 76066);
  assert.equal(rowIndexOfRawPrice(76066.2, 0.1), 760662);
  assert.equal(rowIndexOfRawPrice(76066.25, 0.5), 152132);
  assert.equal(bookRows(book, 1).get(100)?.bid, 3);
});

test("wallThreshold flags only clearly outsized resting rows", () => {
  // A real CoinSwitch book: mostly dust with a few large orders; only the 13.6 BTC row is a wall.
  const book = [0.046, 0.913, 2.16, 0.048, 1.18, 2.12, 0.008, 13.6, 1.32, 0.003, 0.002, 0.132, 0.007, 0.005, 0.009];
  const threshold = wallThreshold(book);
  assert.deepEqual(book.filter((quantity) => quantity >= threshold), [13.6]);
  assert.equal(wallThreshold([1, 1, 1, 1, 1, 0, 0]), 3);
  assert.equal(wallThreshold([1, 2]), Infinity);
});

test("percentile picks the nearest-rank value", () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 0.8), 4);
  assert.equal(percentile([5, 1, 3, 2, 4], 1), 5);
  assert.equal(percentile([], 0.9), 0);
});

test("groupTape merges same-millisecond same-side fills into one order with a VWAP", () => {
  const tape = [
    trade("2026-11-05T18:00:02.000Z", "101", "0.5", "BUY"),
    trade("2026-11-05T18:00:01.000Z", "100", "1", "SELL"),
    trade("2026-11-05T18:00:01.000Z", "99", "3", "SELL"),
    trade("2026-11-05T18:00:01.000Z", "100", "1", "BUY"),
  ];
  const grouped = groupTape(tape);
  assert.equal(grouped.length, 3);
  assert.deepEqual([grouped[1].quantity, grouped[1].price, grouped[1].fills], ["4", "99.25", 2]);
  assert.equal(grouped[2].aggressor_side, "BUY");
  assert.equal(tape[1].quantity, "1", "input is not mutated");
});

test("mergeLargeOrders replaces by time and side, newest first", () => {
  const order = (time: string, side: "BUY" | "SELL", quantity: string) => ({ event_time: time, aggressor_side: side, quantity, vwap: "1", low: "1", high: "1", fills: 1 });
  const merged = mergeLargeOrders(
    [order("2026-11-05T18:00:00Z", "BUY", "1"), order("2026-11-05T18:00:01Z", "SELL", "2")],
    [order("2026-11-05T18:00:01Z", "SELL", "3"), order("2026-11-05T18:00:02Z", "BUY", "5")],
  );
  assert.deepEqual(merged.map((item) => item.quantity), ["5", "3", "1"]);
});

test("mergeGapsForDisplay bridges brief reconnects but keeps separate outages apart", () => {
  const gap = (start: string, end: string) => ({ start, end, seconds: (Date.parse(end) - Date.parse(start)) / 1000 });
  const merged = mergeGapsForDisplay([
    gap("2026-11-05T19:12:31Z", "2026-11-05T19:27:34Z"),
    gap("2026-11-05T18:56:59Z", "2026-11-05T19:12:02Z"), // 29 s online before the next one
    gap("2026-11-05T22:00:00Z", "2026-11-05T22:00:20Z"), // hours later: separate block
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].outages, 2);
  assert.equal(merged[0].end, Date.parse("2026-11-05T19:27:34Z"));
  assert.equal(merged[0].offlineSeconds, 903 + 903);
  assert.equal(merged[1].outages, 1);
});

test("mergeSignals replaces the live window (provisional signals can vanish) and keeps history", () => {
  const signal = (time: string, kind: "absorption" | "exhaustion", provisional = false) => ({
    kind, direction: "bullish" as const, time, origin_time: null, price: "1", zone_low: null, zone_high: null,
    provisional, summary: "", evidence: {}, book: null, mtf: null,
  });
  const history = [signal("2026-11-05T18:10:00Z", "absorption", true), signal("2026-11-05T18:00:00Z", "exhaustion")];
  const merged = mergeSignals(history, [signal("2026-11-05T18:15:00Z", "absorption", true)], "2026-11-05T18:10:00Z");
  assert.deepEqual(merged.map((item) => item.time), ["2026-11-05T18:15:00Z", "2026-11-05T18:00:00Z"]);
  assert.equal(isSignalList(merged), true);
  assert.equal(isSignalList([{ kind: "absorption", time: "x", direction: "sideways" }]), false);
});


test("continuousLadder fills empty rows and spans rowsPerSide around the touch", () => {
  const sparse = { type: "book" as const, event_time: "2026-11-07T00:00:00Z", symbol: "BTCUSDT", bids: [["100.0", "1"], ["97.0", "2"]] as [string, string][], asks: [["101.0", "3"], ["104.0", "4"]] as [string, string][] };
  const rows = continuousLadder(sparse, 1, 3);
  assert.deepEqual(rows.map((row) => row.price), [103, 102, 101, 100, 99, 98]);
  assert.deepEqual(rows.map((row) => [row.bid, row.ask]), [[0, 0], [0, 0], [0, 3], [1, 0], [0, 0], [0, 0]]);
});
