/**
 * Liquidations, open interest and funding for the chart (from /api/v1/liquidations,
 * /api/v1/derivatives and the live stream's liq: and deriv: messages).
 *
 * "long" liquidations are longs closed by force (the exchange sold), "short" ones shorts (it
 * bought). Binance reports at most one liquidation per market per second, so totals are a lower
 * bound.
 */

export type LiquidationOrder = { time: number; side: "BUY" | "SELL"; price: number; quantity: number };
export type LiquidationBar = { time: number; longUsd: number; shortUsd: number; longQuantity: number; shortQuantity: number; longCount: number; shortCount: number };
/** `start`: where the read's time range began (bars are only present for candles with liquidations). */
export type Liquidations = { orders: LiquidationOrder[]; bars: LiquidationBar[]; coverage: string; start: number };
export type DerivativesBar = { time: number; openInterest: number | null; mark: number | null; index: number | null; funding: number | null; nextFunding: number | null };
export type Derivatives = { bars: DerivativesBar[]; before: number | null };
/** The newest mark, index, funding and open interest (deriv: on the stream, once a second). */
export type LiveDerivatives = { time: number; mark: number; index: number; funding: number; nextFunding: number; openInterest: number | null };

const number = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
// API times are UTC. One without an offset would be read as local time by Date.parse (hours off
// outside UTC), so it is read as UTC.
const ZONELESS = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const time = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Date.parse(ZONELESS.test(value) ? `${value}Z` : value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object";

/** /api/v1/liquidations, validated; malformed entries are dropped. Null if it is not that response. */
export function parseLiquidations(body: unknown): Liquidations | null {
  if (!isObject(body) || !Array.isArray(body.liquidations) || !Array.isArray(body.bars)) return null;
  const orders: LiquidationOrder[] = [];
  for (const item of body.liquidations) {
    if (!isObject(item)) continue;
    const at = time(item.event_time);
    const price = number(item.price);
    const quantity = number(item.quantity);
    if (at === null || price === null || quantity === null || (item.side !== "BUY" && item.side !== "SELL")) continue;
    orders.push({ time: at, side: item.side, price, quantity });
  }
  const bars: LiquidationBar[] = [];
  for (const item of body.bars) {
    if (!isObject(item)) continue;
    const at = time(item.time);
    if (at === null) continue;
    bars.push({
      time: at, longUsd: number(item.long_usd) ?? 0, shortUsd: number(item.short_usd) ?? 0,
      longQuantity: number(item.long_quantity) ?? 0, shortQuantity: number(item.short_quantity) ?? 0,
      longCount: number(item.long_count) ?? 0, shortCount: number(item.short_count) ?? 0,
    });
  }
  const range = isObject(body.range) ? time(body.range.start) : null;
  return {
    orders: orders.sort((left, right) => left.time - right.time), bars: bars.sort((left, right) => left.time - right.time),
    coverage: typeof body.coverage === "string" ? body.coverage : "", start: range ?? Math.min(bars[0]?.time ?? Infinity, orders[0]?.time ?? Infinity),
  };
}

/** /api/v1/derivatives, validated. Null if it is not that response. */
export function parseDerivatives(body: unknown): Derivatives | null {
  if (!isObject(body) || !Array.isArray(body.bars)) return null;
  const bars: DerivativesBar[] = [];
  for (const item of body.bars) {
    if (!isObject(item)) continue;
    const at = time(item.time);
    if (at === null) continue;
    bars.push({ time: at, openInterest: number(item.open_interest), mark: number(item.mark_price), index: number(item.index_price), funding: number(item.funding_rate), nextFunding: time(item.next_funding_time) });
  }
  return { bars: bars.sort((left, right) => left.time - right.time), before: number(body.open_interest_before) };
}

/** A liq: message from the stream, or null. */
export function parseLiveLiquidation(value: unknown): (LiquidationOrder & { exchange: string; symbol: string }) | null {
  if (!isObject(value) || value.type !== "liquidation" || typeof value.exchange !== "string" || typeof value.symbol !== "string") return null;
  const at = time(value.event_time);
  const price = number(value.price);
  const quantity = number(value.quantity);
  if (at === null || price === null || quantity === null || quantity <= 0 || (value.side !== "BUY" && value.side !== "SELL")) return null;
  return { exchange: value.exchange, symbol: value.symbol, time: at, side: value.side, price, quantity };
}

/** A deriv: message from the stream, or null. */
export function parseLiveDerivatives(value: unknown): (LiveDerivatives & { exchange: string; symbol: string }) | null {
  if (!isObject(value) || value.type !== "derivatives" || typeof value.exchange !== "string" || typeof value.symbol !== "string") return null;
  const at = time(value.event_time);
  const mark = number(value.mark_price);
  const index = number(value.index_price);
  const funding = number(value.funding_rate);
  const nextFunding = time(value.next_funding_time);
  if (at === null || mark === null || index === null || funding === null || nextFunding === null) return null;
  return { exchange: value.exchange, symbol: value.symbol, time: at, mark, index, funding, nextFunding, openInterest: number(value.open_interest) };
}

/** A newer read of the end of the window replaces everything from where that read began; older
 * bars and orders are kept, and those before `windowStart` (slid out of the window) dropped. */
export function mergeLiquidations(current: Liquidations | null, incoming: Liquidations, windowStart: number): Liquidations {
  if (!current) return incoming;
  const keep = (at: number) => at >= windowStart && at < incoming.start;
  return {
    orders: [...current.orders.filter((order) => keep(order.time)), ...incoming.orders],
    bars: [...current.bars.filter((bar) => keep(bar.time)), ...incoming.bars],
    coverage: incoming.coverage || current.coverage, start: Math.min(windowStart, current.start),
  };
}

/** Adds one streamed liquidation to its order list and to its candle's totals. */
export function addLiquidation(current: Liquidations | null, order: LiquidationOrder, intervalMs: number): Liquidations {
  const base = current ?? { orders: [], bars: [], coverage: "", start: order.time };
  const bucket = Math.floor(order.time / intervalMs) * intervalMs;
  const usd = order.price * order.quantity;
  const long = order.side === "SELL";
  const bars = [...base.bars];
  let index = bars.findIndex((bar) => bar.time === bucket);
  if (index < 0) {
    bars.push({ time: bucket, longUsd: 0, shortUsd: 0, longQuantity: 0, shortQuantity: 0, longCount: 0, shortCount: 0 });
    bars.sort((left, right) => left.time - right.time);
    index = bars.findIndex((bar) => bar.time === bucket);
  }
  const bar = { ...bars[index] };
  if (long) {
    bar.longUsd += usd;
    bar.longQuantity += order.quantity;
    bar.longCount += 1;
  } else {
    bar.shortUsd += usd;
    bar.shortQuantity += order.quantity;
    bar.shortCount += 1;
  }
  bars[index] = bar;
  return { ...base, orders: [...base.orders, order], bars };
}

/**
 * Open interest for each candle start in `times`: the last reading in that candle, else carried
 * over from the one before (open interest is a level, not a flow), and its change from the
 * previous candle. Null until the first reading.
 */
export function openInterestSeries(times: readonly number[], derivatives: Derivatives | null): { value: number | null; change: number | null }[] {
  const readings = new Map((derivatives?.bars ?? []).filter((bar) => bar.openInterest !== null).map((bar) => [bar.time, bar.openInterest as number]));
  let previous = derivatives?.before ?? null;
  return times.map((start) => {
    const value = readings.get(start) ?? previous;
    const change = value !== null && previous !== null ? value - previous : null;
    previous = value;
    return { value, change };
  });
}

/** "2h 14m" until the next funding settlement. */
export function fundingCountdown(nextFunding: number, now: number): string {
  const minutes = Math.max(0, Math.floor((nextFunding - now) / 60_000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m` : `${minutes}m`;
}

/** The perp's premium over the index, in percent. */
export const basisPercent = (mark: number, index: number) => ((mark - index) / index) * 100;

/** Spot vs perpetual CVD per candle (/api/v1/cvd/spot-perp): null where a venue has no data. */
export type SpotPerpBar = { time: number; perpDelta: number | null; spotDelta: number | null; perpCvd: number | null; spotCvd: number | null };
export type SpotPerp = { bars: SpotPerpBar[]; spotSince: number | null };

export function parseSpotPerp(body: unknown): SpotPerp | null {
  if (!isObject(body) || !Array.isArray(body.bars)) return null;
  const bars: SpotPerpBar[] = [];
  for (const item of body.bars) {
    if (!isObject(item)) continue;
    const at = time(item.time);
    if (at === null) continue;
    bars.push({ time: at, perpDelta: number(item.perp_delta), spotDelta: number(item.spot_delta), perpCvd: number(item.perp_cvd), spotCvd: number(item.spot_cvd) });
  }
  return { bars: bars.sort((left, right) => left.time - right.time), spotSince: time(body.spot_since) };
}

/** A newer read of the newest candles replaces those candles (the server's CVD is anchored to the
 * session, so values from different reads join up); candles before `windowStart` are dropped. */
export function mergeSpotPerp(current: SpotPerp | null, incoming: SpotPerp, windowStart: number): SpotPerp {
  if (!current) return incoming;
  const byTime = new Map(current.bars.filter((bar) => bar.time >= windowStart).map((bar) => [bar.time, bar]));
  for (const bar of incoming.bars) byTime.set(bar.time, bar);
  return { bars: [...byTime.values()].sort((left, right) => left.time - right.time), spotSince: incoming.spotSince ?? current.spotSince };
}

/** The two CVDs for each candle start in `times` (null where not known yet). */
export function spotPerpSeries(times: readonly number[], data: SpotPerp | null): { perp: number | null; spot: number | null; sessionStart: number }[] {
  const byTime = new Map((data?.bars ?? []).map((bar) => [bar.time, bar]));
  return times.map((start) => {
    const bar = byTime.get(start);
    return { perp: bar?.perpCvd ?? null, spot: bar?.spotCvd ?? null, sessionStart: Math.floor(start / 86_400_000) * 86_400_000 };
  });
}
