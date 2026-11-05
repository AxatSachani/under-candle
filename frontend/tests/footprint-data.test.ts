import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatQuantity,
  historicalRange,
  indexBars,
  indexProfile,
  isFootprintResponse,
  isMarketStatus,
  mergeBars,
  priceIndexOf,
  rowSizeLabel,
} from "../app/components/footprint-data.ts";
import type { FootprintBar, FootprintRow } from "../app/components/footprint-types.ts";

const row = (price: string, bid: string, ask: string, flags: Partial<FootprintRow> = {}): FootprintRow => ({
  price,
  bid,
  ask,
  delta: String(Number(ask) - Number(bid)),
  volume: String(Number(ask) + Number(bid)),
  buy_imbalance: false,
  sell_imbalance: false,
  buy_stacked: false,
  sell_stacked: false,
  is_poc: false,
  ...flags,
});

const bar = (time: string, rows: FootprintRow[], extra: Partial<FootprintBar> = {}): FootprintBar => ({
  time,
  open: rows.length ? rows[0].price : null,
  high: rows.length ? rows[rows.length - 1].price : null,
  low: rows.length ? rows[0].price : null,
  close: rows.length ? rows[rows.length - 1].price : null,
  trades: rows.length,
  rows,
  volume: String(rows.reduce((total, item) => total + Number(item.volume), 0)),
  delta: String(rows.reduce((total, item) => total + Number(item.delta), 0)),
  poc: rows[0]?.price ?? null,
  vah: rows.at(-1)?.price ?? null,
  val: rows[0]?.price ?? null,
  ...extra,
});

test("formatQuantity trims decimals by magnitude", () => {
  assert.equal(formatQuantity(0), "0");
  assert.equal(formatQuantity(0.0012), "0.001");
  assert.equal(formatQuantity(0.07), "0.07");
  assert.equal(formatQuantity(1.234), "1.23");
  assert.equal(formatQuantity(12.34), "12.3");
  assert.equal(formatQuantity(-123.4), "-123");
});

test("every supported aggregation maps bucket prices to distinct integer rows", () => {
  for (const step of [0.1, 0.2, 0.5, 1, 2, 5, 10, 25]) {
    const base = 76_000;
    const indexes = Array.from({ length: 50 }, (_, offset) => priceIndexOf(base + offset * step, step));
    assert.equal(new Set(indexes).size, 50, `step ${step}`);
    assert.deepEqual(indexes, indexes.map((_, offset) => indexes[0] + offset), `step ${step} rows are contiguous`);
  }
  assert.equal(priceIndexOf(76130.2, 0.1), 761302);
  assert.equal(priceIndexOf(76130.4, 0.2), 380652);
});

test("indexBars keeps empty candles, parses OHLC and accumulates CVD", () => {
  const bars = [
    bar("2026-11-05T17:00:00+00:00", [row("100", "1", "3"), row("101", "0.5", "0")]),
    bar("2026-11-05T17:05:00+00:00", []),
    bar("2026-11-05T17:10:00+00:00", [row("101", "4", "1", { sell_imbalance: true })]),
  ];
  const indexed = indexBars(bars, 1);
  assert.equal(indexed.length, 3);
  assert.equal(indexed[0].rows.get(100)?.ask, 3);
  assert.equal(indexed[0].maxSide, 3);
  assert.equal(indexed[0].maxVolume, 4);
  assert.equal(indexed[1].rows.size, 0);
  assert.equal(indexed[1].open, null);
  assert.equal(indexed[2].rows.get(101)?.source.sell_imbalance, true);
  assert.deepEqual(indexed.map((item) => item.cvd), [1.5, 1.5, -1.5]);
});

test("sparse rows across a large price range are indexed without a synthetic ladder", () => {
  const rows = [row("20000", "1", "0"), row("90000", "0", "2")];
  const [indexed] = indexBars([bar("2026-11-05T17:00:00+00:00", rows)], 0.25);
  assert.equal(indexed.rows.size, 2);
  assert.ok(indexed.rows.has(80_000));
  assert.ok(indexed.rows.has(360_000));
});

test("indexProfile handles a missing profile and marks POC/value area rows", () => {
  assert.equal(indexProfile(undefined, 1), null);
  const profile = indexProfile(
    { start: "", end: "", rows: [row("100", "1", "1"), row("101", "3", "4")], volume: "9", poc: "101", vah: "101", val: "100" },
    1,
  );
  assert.equal(profile?.pocIndex, 101);
  assert.equal(profile?.valIndex, 100);
  assert.equal(profile?.maxVolume, 7);
});

test("mergeBars replaces the live candle, appends new candles and trims history", () => {
  const history = [
    bar("2026-11-05T17:00:00+00:00", [row("100", "1", "1")]),
    bar("2026-11-05T17:05:00+00:00", [row("100", "1", "1")]),
  ];
  const live = [
    bar("2026-11-05T17:05:00+00:00", [row("100", "2", "5")]),
    bar("2026-11-05T17:10:00+00:00", []),
  ];
  const merged = mergeBars(history, live, 2);
  assert.deepEqual(merged.map((item) => item.time), ["2026-11-05T17:05:00+00:00", "2026-11-05T17:10:00+00:00"]);
  assert.equal(merged[0].rows[0].ask, "5");
});

test("isFootprintResponse rejects invalid API payloads", () => {
  assert.equal(isFootprintResponse(null), false);
  assert.equal(isFootprintResponse({ detail: "Unsupported aggregation" }), false);
  assert.equal(isFootprintResponse({ bars: [], session_profiles: [] }), true);
});

test("historicalRange aligns the end to a bar boundary and spans the requested candles", () => {
  const range = historicalRange("2026-11-05T17:07", 300, 12);
  const end = new Date(range.end);
  assert.equal(end.getTime() % (300 * 1000), 0);
  assert.ok(end.getTime() <= new Date("2026-11-05T17:07").getTime());
  assert.equal(new Date(range.end).getTime() - new Date(range.start).getTime(), 12 * 300 * 1000);
  assert.throws(() => historicalRange("not a date", 300, 12));
});

test("isMarketStatus requires a row-size list that contains the default", () => {
  assert.equal(isMarketStatus({ price_tick: "0.1", display_aggregations: ["0.1", "1"], display_aggregation_default: "1" }), true);
  assert.equal(isMarketStatus({ price_tick: "0.1", display_aggregations: [], display_aggregation_default: "1" }), false);
  assert.equal(isMarketStatus({ price_tick: "0.1", display_aggregations: ["0.5"], display_aggregation_default: "1" }), false);
  assert.equal(isMarketStatus(null), false);
});

test("rowSizeLabel shows dollars with two decimals", () => {
  assert.equal(rowSizeLabel("0.1"), "$0.10");
  assert.equal(rowSizeLabel("0.2"), "$0.20");
  assert.equal(rowSizeLabel("25"), "$25.00");
});
