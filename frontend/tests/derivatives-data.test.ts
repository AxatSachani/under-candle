import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addLiquidation, basisPercent, fundingCountdown, mergeLiquidations, openInterestSeries, parseDerivatives, parseLiquidations, parseLiveDerivatives, parseLiveLiquidation,
} from "../app/components/derivatives-data.ts";

const t = (minute: number) => Date.UTC(2026, 10, 9, 12, minute);

test("responses are validated and malformed entries dropped", () => {
  const parsed = parseLiquidations({
    coverage: "lower bound",
    liquidations: [
      { event_time: new Date(t(1)).toISOString(), side: "SELL", price: "74381.1", quantity: "0.016" },
      { event_time: "nope", side: "SELL", price: "1", quantity: "1" },
      { event_time: new Date(t(2)).toISOString(), side: "HOLD", price: "1", quantity: "1" },
    ],
    bars: [{ time: new Date(t(0)).toISOString(), long_usd: "1190.1", short_usd: "0", long_quantity: "0.016", short_quantity: "0", long_count: 1, short_count: 0 }],
  });
  assert.equal(parsed?.orders.length, 1);
  assert.deepEqual(parsed?.bars[0], { time: t(0), longUsd: 1190.1, shortUsd: 0, longQuantity: 0.016, shortQuantity: 0, longCount: 1, shortCount: 0 });
  assert.equal(parsed?.start, t(0)); // no range given: the earliest bar or order
  assert.equal(parseLiquidations({ detail: "Not Found" }), null);
  const derivatives = parseDerivatives({ open_interest_before: "80000", bars: [{ time: new Date(t(0)).toISOString(), open_interest: "80100", mark_price: "74000", index_price: "74010", funding_rate: "0.0001", next_funding_time: new Date(t(240)).toISOString() }] });
  assert.deepEqual(derivatives, { before: 80000, bars: [{ time: t(0), openInterest: 80100, mark: 74000, index: 74010, funding: 0.0001, nextFunding: t(240) }] });
});

test("stream messages are recognised only when complete", () => {
  const liquidation = { type: "liquidation", exchange: "BINANCE_USDM", symbol: "BTCUSDT", event_time: new Date(t(3)).toISOString(), side: "BUY", price: "74100", quantity: "2" };
  assert.deepEqual(parseLiveLiquidation(liquidation), { exchange: "BINANCE_USDM", symbol: "BTCUSDT", time: t(3), side: "BUY", price: 74100, quantity: 2 });
  assert.equal(parseLiveLiquidation({ ...liquidation, quantity: "0" }), null);
  assert.equal(parseLiveLiquidation({ ...liquidation, type: "trade" }), null);
  const derivatives = { type: "derivatives", exchange: "BINANCE_USDM", symbol: "BTCUSDT", event_time: new Date(t(3)).toISOString(), mark_price: "74000", index_price: "74010", funding_rate: "0.0001", next_funding_time: new Date(t(240)).toISOString(), open_interest: null };
  assert.equal(parseLiveDerivatives(derivatives)?.openInterest, null);
  assert.equal(parseLiveDerivatives({ ...derivatives, mark_price: "x" }), null);
});

test("streamed liquidations join their candle; a newer read replaces only what it covers", () => {
  let state = addLiquidation(null, { time: t(1), side: "SELL", price: 74000, quantity: 0.5 }, 5 * 60_000);
  state = addLiquidation(state, { time: t(2), side: "BUY", price: 74100, quantity: 2 }, 5 * 60_000);
  state = addLiquidation(state, { time: t(6), side: "SELL", price: 73900, quantity: 1 }, 5 * 60_000);
  assert.deepEqual(state.bars.map((bar) => [bar.time, bar.longUsd, bar.shortUsd, bar.longCount, bar.shortCount]), [[t(0), 37000, 148200, 1, 1], [t(5), 73900, 0, 1, 0]]);
  // A read of the last candle only (its range starts at 12:05).
  const fresh = parseLiquidations({ coverage: "", range: { start: new Date(t(5)).toISOString() }, liquidations: [], bars: [{ time: new Date(t(5)).toISOString(), long_usd: "80000", short_usd: "0", long_quantity: "1.1", short_quantity: "0", long_count: 2, short_count: 0 }] })!;
  const merged = mergeLiquidations(state, fresh, t(0));
  assert.deepEqual(merged.bars.map((bar) => [bar.time, bar.longUsd]), [[t(0), 37000], [t(5), 80000]]);
  // Bars that slid out of the window are dropped.
  assert.deepEqual(mergeLiquidations(state, fresh, t(5)).bars.map((bar) => bar.time), [t(5)]);
});

test("open interest carries over candles without a reading, and change is per candle", () => {
  const derivatives = parseDerivatives({ open_interest_before: "100", bars: [
    { time: new Date(t(0)).toISOString(), open_interest: "110" },
    { time: new Date(t(10)).toISOString(), open_interest: "105" },
  ] });
  assert.deepEqual(openInterestSeries([t(0), t(5), t(10)], derivatives), [{ value: 110, change: 10 }, { value: 110, change: 0 }, { value: 105, change: -5 }]);
  assert.deepEqual(openInterestSeries([t(0)], parseDerivatives({ bars: [] })), [{ value: null, change: null }]);
});

test("funding countdown and basis", () => {
  assert.equal(fundingCountdown(t(134), t(0)), "2h 14m");
  assert.equal(fundingCountdown(t(9), t(0)), "9m");
  assert.equal(fundingCountdown(t(0), t(5)), "0m");
  assert.equal(basisPercent(74050, 74000).toFixed(4), "0.0676");
});

test("times without an offset are read as UTC, not local time", () => {
  const parsed = parseDerivatives({ bars: [{ time: "2026-11-09T14:00:00", next_funding_time: "2026-11-09T16:00:00.000", open_interest: "1" }] });
  assert.equal(parsed?.bars[0].time, Date.UTC(2026, 10, 9, 14));
  assert.equal(parsed?.bars[0].nextFunding, Date.UTC(2026, 10, 9, 16));
  assert.equal(parseDerivatives({ bars: [{ time: "2026-11-09T14:00:00+05:30" }] })?.bars[0].time, Date.UTC(2026, 10, 9, 8, 30));
});

test("spot vs perp CVD: parsed, merged by candle and aligned to the chart's candles", async () => {
  const { mergeSpotPerp, parseSpotPerp, spotPerpSeries } = await import("../app/components/derivatives-data.ts");
  const first = parseSpotPerp({ spot_since: new Date(t(2)).toISOString(), bars: [
    { time: new Date(t(0)).toISOString(), perp_delta: "5", spot_delta: null, perp_cvd: "25", spot_cvd: null },
    { time: new Date(t(5)).toISOString(), perp_delta: "-2", spot_delta: "3", perp_cvd: "23", spot_cvd: "2" },
  ] })!;
  assert.equal(first.spotSince, t(2));
  assert.deepEqual(first.bars[0], { time: t(0), perpDelta: 5, spotDelta: null, perpCvd: 25, spotCvd: null });
  const recent = parseSpotPerp({ bars: [{ time: new Date(t(5)).toISOString(), perp_delta: "-1", spot_delta: "4", perp_cvd: "24", spot_cvd: "3" }, { time: new Date(t(10)).toISOString(), perp_delta: "0", spot_delta: "0", perp_cvd: "24", spot_cvd: "3" }] })!;
  const merged = mergeSpotPerp(first, recent, t(0));
  assert.deepEqual(merged.bars.map((bar) => [bar.time, bar.perpCvd, bar.spotCvd]), [[t(0), 25, null], [t(5), 24, 3], [t(10), 24, 3]]);
  assert.equal(merged.spotSince, t(2)); // kept when a newer read does not repeat it
  assert.deepEqual(spotPerpSeries([t(0), t(5), t(15)], merged).map((point) => [point.perp, point.spot]), [[25, null], [24, 3], [null, null]]);
});
