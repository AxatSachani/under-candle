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
  bookDepthSeries,
  cumulativeHeatmap,
  liquidityLevels,
  swingLevels,
  mergeTape,
} from "../app/components/footprint-data.ts";
import type { BookSnapshot, HeatmapResponse, TapeTrade } from "../app/components/footprint-types.ts";
import type { IndexedBar } from "../app/components/footprint-data.ts";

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

test("heatmap price path is indexed by slice time and merged like the cells", () => {
  const times = ["2026-11-05T18:00:00+00:00", "2026-11-05T18:00:30+00:00"];
  const history = { ...heatmap(times, []), prices: [[0, "100", "101", "99.5", "100.5"], [1, "100.5", "102", "100", "101"]] as HeatmapResponse["prices"] };
  const live = { ...heatmap(["2026-11-05T18:00:30+00:00", "2026-11-05T18:01:00+00:00"], []), prices: [[0, "100.5", "103", "100", "102"], [1, "102", "102.5", "101", "101.5"]] as HeatmapResponse["prices"] };
  const merged = mergeHeatmap(history, live);
  assert.deepEqual(merged.prices, [[0, "100", "101", "99.5", "100.5"], [1, "100.5", "103", "100", "102"], [2, "102", "102.5", "101", "101.5"]]);
  const indexed = indexHeatmap(merged, 1, 60);
  assert.deepEqual(indexed.prices.map((point) => [new Date(point.time).toISOString().slice(11, 19), point.high, point.close]), [
    ["18:00:00", 101, 100.5], ["18:00:30", 103, 102], ["18:01:00", 102.5, 101.5],
  ]);
  // Older responses without a price path still index.
  assert.deepEqual(indexHeatmap(heatmap(times, []), 1, 60).prices, []);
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

test("bookDepthSeries sums resting size within the band of each full-depth slice's price", () => {
  const times = ["2026-11-05T18:00:00+00:00", "2026-11-05T18:00:30+00:00"];
  const response: HeatmapResponse = {
    ...heatmap(times, [
      // $10 rows; slice 0 closes at 1000: band ±0.1% = 999–1001, so rows 990 (overlaps) and 1000.
      [0, "980", "50", "0"], [0, "990", "4", "0"], [0, "1000", "1", "2"], [0, "1010", "0", "7"], [0, "1020", "0", "40"],
      [1, "1000", "9", "9"],
    ]),
    slices: [{ time: times[0], snapshots: 10, full: true }, { time: times[1], snapshots: 10, full: false }],
    prices: [[0, "999", "1001", "998", "1000"], [1, "1000", "1000", "1000", "1000"]],
  };
  const series = bookDepthSeries(indexHeatmap(response, 10, 60), 10, 60, 0.001);
  // Slice 1 is top-levels only and is left out. Bids: rows 990 + 1000; asks: row 1000 only
  // (row 1010 starts above 1001).
  assert.deepEqual(series, [{ time: Date.parse(times[0]), bid: 5, ask: 2 }]);
  // The flag survives a live merge.
  const merged = mergeHeatmap(response, { ...heatmap([times[1]], []), slices: [{ time: times[1], snapshots: 3, full: true }] });
  assert.deepEqual(merged.slices.map((slice) => slice.full), [true, true]);
});

test("cumulativeHeatmap sums resting size outward from each full-depth slice's close", () => {
  const times = ["2026-11-05T18:00:00+00:00", "2026-11-05T18:00:30+00:00"];
  const response: HeatmapResponse = {
    ...heatmap(times, [
      // Close 1000 (row 100). Row 1030 has no orders: it keeps the running total.
      [0, "980", "50", "0"], [0, "990", "4", "0"], [0, "1000", "1", "2"], [0, "1010", "0", "7"], [0, "1020", "0", "40"], [0, "1040", "0", "1"],
      [1, "1000", "9", "9"],
    ]),
    slices: [{ time: times[0], snapshots: 10, full: true }, { time: times[1], snapshots: 10, full: false }],
    prices: [[0, "999", "1001", "998", "1000"], [1, "1000", "1000", "1000", "1000"]],
  };
  const cumulative = cumulativeHeatmap(indexHeatmap(response, 10, 60), 10);
  const [first, second] = cumulative.candles.get(Date.parse(times[0])) ?? [];
  assert.deepEqual(Object.fromEntries(first), {
    98: { bid: 55, ask: 0 }, 99: { bid: 5, ask: 0 }, 100: { bid: 1, ask: 2 },
    101: { bid: 0, ask: 9 }, 102: { bid: 0, ask: 49 }, 103: { bid: 0, ask: 49 }, 104: { bid: 0, ask: 50 },
  });
  // Top-levels-only slices would understate the totals and are left empty.
  assert.equal(second.size, 0);
  assert.equal(cumulative.max, 55);
});

test("liquidityLevels finds lasting walls and whether price traded into them or they were pulled", () => {
  // 10 slices of 30 s in one 5-minute candle, $10 rows; price trades around 1000.
  const start = Date.parse("2026-11-05T18:00:00+00:00");
  const times = Array.from({ length: 10 }, (_, index) => new Date(start + index * 30_000).toISOString());
  const cells: [number, string, string, string][] = [];
  for (let slice = 0; slice < 10; slice += 1) {
    cells.push([slice, "1000", "1", "1"]);
    // Ask wall at 1050 for slices 0–4 (one weak slice at 2), gone afterwards; price never reaches it.
    if (slice <= 4) cells.push([slice, "1050", "0", slice === 2 ? "3" : "60"]);
    // Bid wall at 970 for slices 1–5; price trades down into it at slice 5.
    if (slice >= 1 && slice <= 5) cells.push([slice, "970", "55", "0"]);
    // Ask wall at 1100 from slice 6 to the newest slice: still standing.
    if (slice >= 6) cells.push([slice, "1100", "0", slice === 9 ? "80" : "70"]);
    // A two-slice blip is too short to count.
    if (slice === 7 || slice === 8) cells.push([slice, "900", "90", "0"]);
    // Starts above the threshold, then holds above half of it: one level through slice 5.
    if (slice <= 5) cells.push([slice, "1200", "0", slice <= 1 ? "60" : "30"]);
  }
  const response: HeatmapResponse = {
    ...heatmap(times, cells),
    slices: times.map((time) => ({ time, snapshots: 10, full: true })),
    prices: times.map((_, index) => [index, "1000", index === 5 ? "1001" : "1004", index === 5 ? "975" : "996", "1000"] as [number, string, string, string, string]),
  };
  const levels = liquidityLevels(indexHeatmap(response, 10, 300), 10, 300, start, start + 300_000, 50);
  const byRow = Object.fromEntries(levels.map((level) => [level.row, level]));
  assert.deepEqual(Object.keys(byRow).map(Number).sort((left, right) => left - right), [97, 105, 110, 120]);
  assert.deepEqual({ last: byRow[120].last, max: byRow[120].max, latest: byRow[120].latest }, { last: start + 5 * 30_000, max: 60, latest: 30 });
  assert.deepEqual(
    { side: byRow[105].side, start: byRow[105].start, last: byRow[105].last, max: byRow[105].max, active: byRow[105].active, outcome: byRow[105].outcome },
    { side: "ask", start, last: start + 4 * 30_000, max: 60, active: false, outcome: "pulled" },
  );
  assert.equal(byRow[97].outcome, "traded");
  assert.equal(byRow[97].side, "bid");
  assert.deepEqual({ active: byRow[110].active, outcome: byRow[110].outcome, latest: byRow[110].latest }, { active: true, outcome: null, latest: 80 });
});

test("swingLevels finds swing highs and lows and where price swept them", () => {
  const bar = (high: number | null, low: number | null, volume = 1) => ({ high, low, volume }) as unknown as IndexedBar;
  const bars = [
    bar(10, 5), bar(12, 6), bar(15, 7, 40), bar(13, 4, 30), bar(11, 6),
    bar(null, null), bar(14, 8), bar(16, 9), bar(15, 8), bar(15, 8),
  ];
  const levels = swingLevels(bars, 2);
  assert.deepEqual(levels.map(({ side, index, price, volume, sweptAt }) => ({ side, index, price, volume, sweptAt })), [
    // High 15 at bar 2 is swept by bar 7 (16); 16 at bar 7 holds (later bars only reach 15,
    // and an equal high does not sweep). The empty bar 5 is skipped as a neighbour.
    { side: "high", index: 2, price: 15, volume: 40, sweptAt: 7 },
    { side: "high", index: 7, price: 16, volume: 1, sweptAt: null },
    { side: "low", index: 3, price: 4, volume: 30, sweptAt: null },
  ]);
  // A swing needs `swing` bars after it: without bar 9, bar 7 is not confirmed yet.
  assert.deepEqual(swingLevels(bars.slice(0, 9), 2).filter((level) => level.side === "high").map((level) => level.index), [2]);
});
