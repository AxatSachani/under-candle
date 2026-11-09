import type {
  BookRows,
  AlertEvent,
  DataChanged,
  BookSnapshot,
  FeedGap,
  FootprintBar,
  FootprintResponse,
  FootprintRow,
  HeatmapResponse,
  LargeOrder,
  Market,
  OrderFlowSignal,
  SessionProfile,
  SignalKind,
  TapeTrade,
} from "./footprint-types";

export type ParsedRow = {
  bid: number;
  ask: number;
  volume: number;
  delta: number;
  source: FootprintRow;
};

export type IndexedBar = {
  bar: FootprintBar;
  time: Date;
  rows: Map<number, ParsedRow>;
  maxSide: number;
  maxVolume: number;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number;
  delta: number;
  /** Session-anchored CVD from the API when present; otherwise cumulative over the loaded bars. */
  cvd: number;
  sessionStart: string | null;
  pocIndex: number | null;
  vahIndex: number | null;
  valIndex: number | null;
};

export type IndexedProfile = {
  rows: Map<number, ParsedRow>;
  maxVolume: number;
  pocIndex: number | null;
  vahIndex: number | null;
  valIndex: number | null;
};

export const toNumber = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Quantities in BTC: fewer decimals as size grows so cells stay readable. */
export const formatQuantity = (value: number): string => {
  if (value === 0) return "0";
  const magnitude = Math.abs(value);
  const digits = magnitude >= 100 ? 0 : magnitude >= 10 ? 1 : magnitude >= 1 ? 2 : 3;
  return String(Number(value.toFixed(digits)));
};

export const priceIndexOf = (price: number, step: number) => Math.round(price / step);

function parseRows(rows: FootprintRow[], step: number) {
  const parsed = new Map<number, ParsedRow>();
  let maxSide = 0;
  let maxVolume = 0;
  for (const row of rows) {
    const price = toNumber(row.price);
    if (price === null) continue;
    const bid = toNumber(row.bid) ?? 0;
    const ask = toNumber(row.ask) ?? 0;
    parsed.set(priceIndexOf(price, step), { bid, ask, volume: bid + ask, delta: ask - bid, source: row });
    maxSide = Math.max(maxSide, bid, ask);
    maxVolume = Math.max(maxVolume, bid + ask);
  }
  return { parsed, maxSide, maxVolume };
}

const optionalIndex = (price: string | null, step: number): number | null => {
  const value = toNumber(price);
  return value === null ? null : priceIndexOf(value, step);
};

// Parsed rows per bar object. Live updates replace only the forming bar, so re-indexing the
// window re-parses one bar instead of all of them.
const parsedRowsCache = new WeakMap<FootprintBar, { step: number; value: ReturnType<typeof parseRows> }>();

function cachedRows(bar: FootprintBar, step: number) {
  const hit = parsedRowsCache.get(bar);
  if (hit && hit.step === step) return hit.value;
  const value = parseRows(bar.rows, step);
  parsedRowsCache.set(bar, { step, value });
  return value;
}

export function indexBars(bars: FootprintBar[], step: number): IndexedBar[] {
  let cvd = 0;
  return bars.map((bar) => {
    const { parsed, maxSide, maxVolume } = cachedRows(bar, step);
    const delta = toNumber(bar.delta) ?? 0;
    cvd += delta;
    const sessionCvd = toNumber(bar.session_cvd ?? null);
    return {
      bar,
      time: new Date(bar.time),
      rows: parsed,
      maxSide,
      maxVolume,
      open: toNumber(bar.open),
      high: toNumber(bar.high),
      low: toNumber(bar.low),
      close: toNumber(bar.close),
      volume: toNumber(bar.volume) ?? 0,
      delta,
      cvd: sessionCvd ?? cvd,
      sessionStart: bar.session_start ?? null,
      pocIndex: optionalIndex(bar.poc, step),
      vahIndex: optionalIndex(bar.vah, step),
      valIndex: optionalIndex(bar.val, step),
    };
  });
}

export function indexProfile(profile: SessionProfile | undefined, step: number): IndexedProfile | null {
  if (!profile) return null;
  const { parsed, maxVolume } = parseRows(profile.rows, step);
  return {
    rows: parsed,
    maxVolume,
    pocIndex: optionalIndex(profile.poc, step),
    vahIndex: optionalIndex(profile.vah, step),
    valIndex: optionalIndex(profile.val, step),
  };
}

export function isFootprintResponse(value: unknown): value is FootprintResponse {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<FootprintResponse>;
  return Array.isArray(candidate.bars) && Array.isArray(candidate.session_profiles);
}

/** Replace candles that changed, append new ones, and keep the newest `limit`. */
export function mergeBars(current: FootprintBar[], incoming: FootprintBar[], limit: number): FootprintBar[] {
  const byTime = new Map(current.map((bar) => [bar.time, bar] as const));
  for (const bar of incoming) byTime.set(bar.time, bar);
  return [...byTime.values()].sort((left, right) => Date.parse(left.time) - Date.parse(right.time)).slice(-limit);
}

export type MarketStatus = {
  price_tick: string;
  display_aggregations: string[];
  display_aggregation_default: string;
};

export function isMarketStatus(value: unknown): value is MarketStatus {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<MarketStatus>;
  return (
    typeof candidate.price_tick === "string" &&
    typeof candidate.display_aggregation_default === "string" &&
    Array.isArray(candidate.display_aggregations) &&
    candidate.display_aggregations.length > 0 &&
    candidate.display_aggregations.every((item) => typeof item === "string") &&
    candidate.display_aggregations.includes(candidate.display_aggregation_default)
  );
}

/** "0.1" → "$0.10", "25" → "$25.00". */
export const rowSizeLabel = (value: string): string => `$${Number(value).toFixed(2)}`;


export function isBookSnapshot(value: unknown): value is BookSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BookSnapshot>;
  return candidate.type === "book" && Array.isArray(candidate.bids) && Array.isArray(candidate.asks) && typeof candidate.event_time === "string";
}

/**
 * Naked POCs: the POC row of each completed session that no later bar has traded through
 * (a bar touches the row when its low is at or below the row top and its high at or above
 * the row bottom). Newest sessions first.
 */
export function findNakedPocs(
  profiles: { end: string; complete?: boolean; poc: string | null }[],
  bars: { time: string; low: string | null; high: string | null }[],
  step: number,
): { price: number; from: number; label: string }[] {
  const dayLabel = new Intl.DateTimeFormat([], { day: "2-digit", month: "short" });
  const result: { price: number; from: number; label: string }[] = [];
  for (const profile of profiles) {
    if (!profile.complete || profile.poc === null) continue;
    const price = Number(profile.poc);
    const end = Date.parse(profile.end);
    const touched = bars.some((bar) => Date.parse(bar.time) >= end && bar.low !== null && bar.high !== null && Number(bar.low) <= price + step && Number(bar.high) >= price);
    if (!touched) result.push({ price, from: end, label: dayLabel.format(new Date(end - 1)) });
  }
  return result.reverse();
}

export function isBookRows(value: unknown): value is BookRows {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BookRows>;
  return typeof candidate.row_size === "string" && Array.isArray(candidate.bids) && Array.isArray(candidate.asks) && typeof candidate.event_time === "string";
}

/** Grouped rows as a book snapshot whose levels are row floors (grouping them again at the
 * same row size changes nothing), so ladder, depth and book strip can draw them directly. */
export function rowsToBook(rows: BookRows, symbol = "BTCUSDT"): BookSnapshot {
  return { type: "book", event_time: rows.event_time, symbol, bids: rows.bids, asks: rows.asks };
}

export function isTapeTrade(value: unknown): value is TapeTrade {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<TapeTrade>;
  return (
    typeof candidate.price === "string" &&
    typeof candidate.quantity === "string" &&
    typeof candidate.event_time === "string" &&
    (candidate.aggressor_side === "BUY" || candidate.aggressor_side === "SELL")
  );
}

export function isHeatmapResponse(value: unknown): value is HeatmapResponse {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<HeatmapResponse>;
  return Array.isArray(candidate.slices) && Array.isArray(candidate.cells) && typeof candidate.slice_seconds === "number";
}

const tradeKey = (trade: TapeTrade) => `${trade.event_time}|${trade.price}|${trade.quantity}|${trade.aggressor_side}`;

/**
 * Newest-first tape: `seed` from the REST snapshot, `live` from the WebSocket (oldest first).
 * Trades have no IDs, so a live trade that is identical (time, price, size, side) to one in the
 * seed, and not newer than it, is treated as the same print — each seed copy matches once.
 */
export function mergeTape(seed: TapeTrade[], live: TapeTrade[], limit: number): TapeTrade[] {
  const unmatched = new Map<string, number>();
  for (const trade of seed) unmatched.set(tradeKey(trade), (unmatched.get(tradeKey(trade)) ?? 0) + 1);
  const newestSeed = seed.length ? Date.parse(seed[0].event_time) : -Infinity;
  const fresh: TapeTrade[] = [];
  for (const trade of live) {
    const key = tradeKey(trade);
    const remaining = unmatched.get(key) ?? 0;
    if (remaining > 0 && Date.parse(trade.event_time) <= newestSeed) {
      unmatched.set(key, remaining - 1);
      continue;
    }
    fresh.push(trade);
  }
  return [...fresh.reverse(), ...seed].slice(0, limit);
}

export type LadderRow = {
  index: number;
  price: number;
  bid: number;
  ask: number;
};

/** Display row of a raw (un-bucketed) price: floor on exact 1e-8 units, matching the API. */
export const rowIndexOfRawPrice = (price: number, step: number): number =>
  Math.floor(Math.round(price * 1e8) / Math.round(step * 1e8));

/** Book levels summed into display rows of `step`. */
export function bookRows(book: BookSnapshot, step: number): Map<number, LadderRow> {
  const rows = new Map<number, LadderRow>();
  const add = (levels: BookSnapshot["bids"], side: "bid" | "ask") => {
    for (const [priceText, quantityText] of levels) {
      const price = Number(priceText);
      const quantity = Number(quantityText);
      if (!Number.isFinite(price) || !Number.isFinite(quantity)) continue;
      const index = rowIndexOfRawPrice(price, step);
      const row = rows.get(index) ?? { index, price: index * step, bid: 0, ask: 0 };
      row[side] += quantity;
      rows.set(index, row);
    }
  };
  add(book.bids, "bid");
  add(book.asks, "ask");
  return rows;
}

/**
 * Group book levels into display rows of `step` (floor, like the API). Returns rows from the
 * highest ask down to the lowest bid, at most `maxRows` centred on the touch.
 */
/**
 * Continuous ladder rows (empty rows included) from `rowsPerSide` rows above the best ask down
 * to `rowsPerSide` rows below the best bid, highest price first, so prices never skip.
 */
export function continuousLadder(book: BookSnapshot, step: number, rowsPerSide: number): LadderRow[] {
  const rows = bookRows(book, step);
  if (!rows.size) return [];
  const bestBid = book.bids.length ? rowIndexOfRawPrice(Number(book.bids[0][0]), step) : null;
  const bestAsk = book.asks.length ? rowIndexOfRawPrice(Number(book.asks[0][0]), step) : null;
  const top = (bestAsk ?? bestBid ?? 0) + rowsPerSide - 1;
  const bottom = (bestBid ?? bestAsk ?? 0) - rowsPerSide + 1;
  const ladder: LadderRow[] = [];
  for (let index = top; index >= bottom; index -= 1) ladder.push(rows.get(index) ?? { index, price: index * step, bid: 0, ask: 0 });
  return ladder;
}

export function bookToLadder(book: BookSnapshot, step: number, maxRows: number): LadderRow[] {
  const ordered = [...bookRows(book, step).values()].sort((left, right) => right.index - left.index);
  if (ordered.length <= maxRows) return ordered;
  const bestBid = book.bids.length ? rowIndexOfRawPrice(Number(book.bids[0][0]), step) : ordered[0].index;
  const touch = ordered.findIndex((row) => row.index <= bestBid);
  const start = Math.max(0, Math.min(ordered.length - maxRows, touch - Math.floor(maxRows / 2)));
  return ordered.slice(start, start + maxRows);
}

/**
 * Size from which a resting row counts as a liquidity "wall": `multiple` × the mean of the
 * non-empty rows. Most levels hold dust (0.001 BTC), so a median-based rule flags half the
 * book; the mean is pulled up by the large orders and only clearly outsized rows clear it.
 * Returns Infinity when there are too few rows to judge.
 */
export function wallThreshold(quantities: number[], multiple = 3): number {
  const values = quantities.filter((value) => value > 0);
  if (values.length < 5) return Infinity;
  return (values.reduce((total, value) => total + value, 0) / values.length) * multiple;
}

/** Value at percentile `p` (0..1) of the given numbers; 0 for an empty list. */
export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export type IndexedHeatmap = {
  sliceSeconds: number;
  /** Candle start (ms) → per-slice maps of price row → mean resting {bid, ask}. */
  candles: Map<number, Map<number, { bid: number; ask: number }>[]>;
  slicesPerCandle: number;
  max: number;
  /** Traded price per slice (slice start ms, oldest first), for the price path. */
  prices: { time: number; open: number; high: number; low: number; close: number }[];
  /** Start (ms) of every slice that comes from the full-depth book. */
  full: Set<number>;
};

export function indexHeatmap(response: HeatmapResponse, step: number, intervalSeconds: number): IndexedHeatmap {
  const slicesPerCandle = Math.max(1, Math.round(intervalSeconds / response.slice_seconds));
  const intervalMs = intervalSeconds * 1000;
  const candles = new Map<number, Map<number, { bid: number; ask: number }>[]>();
  const sliceTimes = response.slices.map((slice) => Date.parse(slice.time));
  let max = 0;
  for (const [sliceIndex, priceText, bidText, askText] of response.cells) {
    const time = sliceTimes[sliceIndex];
    if (time === undefined) continue;
    const candleTime = Math.floor(time / intervalMs) * intervalMs;
    const sub = Math.floor((time - candleTime) / (response.slice_seconds * 1000));
    let slices = candles.get(candleTime);
    if (!slices) {
      slices = Array.from({ length: slicesPerCandle }, () => new Map());
      candles.set(candleTime, slices);
    }
    const bid = Number(bidText);
    const ask = Number(askText);
    slices[sub]?.set(priceIndexOf(Number(priceText), step), { bid, ask });
    max = Math.max(max, bid + ask);
  }
  const prices = (response.prices ?? [])
    .filter(([sliceIndex]) => sliceTimes[sliceIndex] !== undefined)
    .map(([sliceIndex, open, high, low, close]) => ({ time: sliceTimes[sliceIndex], open: Number(open), high: Number(high), low: Number(low), close: Number(close) }))
    .sort((left, right) => left.time - right.time);
  const full = new Set(response.slices.filter((slice) => slice.full).map((slice) => Date.parse(slice.time)));
  return { sliceSeconds: response.slice_seconds, candles, slicesPerCandle, max, prices, full };
}

export type DepthPoint = { time: number; bid: number; ask: number };

/**
 * Resting bids and asks within ±`band` (a fraction, 0.001 = 0.1%) of each slice's last traded
 * price: bid rows overlapping [price × (1 − band), price], ask rows overlapping
 * [price, price × (1 + band)]. Only full-depth slices are used — the top levels alone cover
 * a few dollars and would understate the depth.
 */
export function bookDepthSeries(heatmap: IndexedHeatmap, step: number, intervalSeconds: number, band: number): DepthPoint[] {
  const intervalMs = intervalSeconds * 1000;
  const sliceMs = heatmap.sliceSeconds * 1000;
  const series: DepthPoint[] = [];
  for (const point of heatmap.prices) {
    if (!heatmap.full.has(point.time)) continue;
    const candleTime = Math.floor(point.time / intervalMs) * intervalMs;
    const slice = heatmap.candles.get(candleTime)?.[Math.floor((point.time - candleTime) / sliceMs)];
    if (!slice) continue;
    const low = point.close * (1 - band);
    const high = point.close * (1 + band);
    let bid = 0;
    let ask = 0;
    for (const [index, cell] of slice) {
      const price = index * step;
      if (price + step > low && price <= point.close) bid += cell.bid;
      if (price + step > point.close && price <= high) ask += cell.ask;
    }
    series.push({ time: point.time, bid, ask });
  }
  return series;
}

/**
 * The heatmap as cumulative depth (aggregated market depth): each row holds all resting size
 * between the slice's traded close and that row, bids summed downward and asks upward, so a
 * cell reads "this much must trade before price gets here". Only full-depth slices are kept:
 * the top levels alone would understate the totals. Rows inside the book without orders keep
 * the running total, so the map has no holes.
 */
export function cumulativeHeatmap(heatmap: IndexedHeatmap, step: number): IndexedHeatmap {
  const sliceMs = heatmap.sliceSeconds * 1000;
  const closes = new Map(heatmap.prices.map((point) => [point.time, point.close] as const));
  const candles = new Map<number, Map<number, { bid: number; ask: number }>[]>();
  let max = 0;
  for (const [candleTime, slices] of heatmap.candles) {
    candles.set(candleTime, slices.map((slice, sliceIndex) => {
      const time = candleTime + sliceIndex * sliceMs;
      const close = closes.get(time);
      const cumulative = new Map<number, { bid: number; ask: number }>();
      if (close === undefined || !heatmap.full.has(time) || !slice.size) return cumulative;
      const closeRow = Math.floor(close / step + 1e-9);
      const rows = [...slice.keys()];
      const lowest = Math.min(...rows);
      const highest = Math.max(...rows);
      let total = 0;
      for (let index = closeRow; index <= highest; index += 1) {
        total += slice.get(index)?.ask ?? 0;
        if (total > 0) cumulative.set(index, { bid: 0, ask: total });
      }
      total = 0;
      for (let index = closeRow; index >= lowest; index -= 1) {
        total += slice.get(index)?.bid ?? 0;
        if (total > 0) cumulative.set(index, { bid: total, ask: cumulative.get(index)?.ask ?? 0 });
      }
      for (const cell of cumulative.values()) max = Math.max(max, cell.bid, cell.ask);
      return cumulative;
    }));
  }
  return { ...heatmap, candles, max };
}

export type SwingLevel = {
  /** A swing high (buy-side liquidity above it) or swing low (sell-side below it). */
  side: "high" | "low";
  /** Bar index of the swing and its exact high or low. */
  index: number;
  price: number;
  /** Traded volume of the swing bar (base asset). */
  volume: number;
  /** First later bar that traded through the price, or null while it holds. */
  sweptAt: number | null;
};

/**
 * Swing highs and lows: a bar whose high is above the highs of the `swing` bars before it and
 * not below those after it (lows mirrored), so a double top yields one level, not two. Each
 * level holds until a later bar trades beyond it (a high above it, or a low below it).
 * Bars without trades are ignored as neighbours; the last `swing` bars are not yet confirmed.
 */
export function swingLevels(bars: IndexedBar[], swing: number): SwingLevel[] {
  const levels: SwingLevel[] = [];
  for (const side of ["high", "low"] as const) {
    const value = (bar: IndexedBar) => (side === "high" ? bar.high : bar.low);
    // Positive when `a` is beyond `b` in the swing's direction.
    const beyond = (a: number, b: number) => (side === "high" ? a - b : b - a);
    for (let index = swing; index < bars.length - swing; index += 1) {
      const price = value(bars[index]);
      if (price === null) continue;
      let pivot = true;
      for (let offset = 1; offset <= swing && pivot; offset += 1) {
        const before = value(bars[index - offset]);
        const after = value(bars[index + offset]);
        if (before !== null && beyond(price, before) <= 0) pivot = false;
        if (after !== null && beyond(price, after) < 0) pivot = false;
      }
      if (!pivot) continue;
      let sweptAt: number | null = null;
      for (let later = index + 1; later < bars.length; later += 1) {
        const other = value(bars[later]);
        if (other !== null && beyond(other, price) > 0) {
          sweptAt = later;
          break;
        }
      }
      levels.push({ side, index, price, volume: bars[index].volume, sweptAt });
    }
  }
  return levels;
}

export type LiquidityLevel = {
  row: number;
  side: "bid" | "ask";
  /** First and last strong slice (start ms); the level spans [start, last + slice). */
  start: number;
  last: number;
  /** Peak and latest mean resting size while strong. */
  max: number;
  latest: number;
  /** Still standing at the newest recorded slice. */
  active: boolean;
  /** How it ended: price traded into the row, or the orders left first; null when active or
   * when the book stopped being recorded. */
  outcome: "traded" | "pulled" | null;
};

/**
 * Resting-liquidity levels in [from, to): a level starts where a row holds at least `threshold`
 * on one side and continues while that side keeps at least `keepShare` of it (hysteresis, so a
 * wall hovering around the threshold is one level, not many). It survives up to `maxGap` weaker
 * slices in a row (orders flicker) and must last `minSlices` strong slices to count; a slice
 * without book data ends it with no outcome. When a level ends, the traded
 * price over its last strong slice and the following `maxGap + 1` slices decides whether price
 * reached the row ("traded") or the orders were withdrawn first ("pulled").
 */
export function liquidityLevels(
  heatmap: IndexedHeatmap, step: number, intervalSeconds: number, from: number, to: number, threshold: number,
  minSlices = 3, maxGap = 2, keepShare = 0.5,
): LiquidityLevel[] {
  const intervalMs = intervalSeconds * 1000;
  const sliceMs = heatmap.sliceSeconds * 1000;
  const sliceAt = (time: number) => {
    const candleTime = Math.floor(time / intervalMs) * intervalMs;
    return heatmap.candles.get(candleTime)?.[Math.round((time - candleTime) / sliceMs)];
  };
  let newest = -Infinity;
  for (const [candleTime, slices] of heatmap.candles) {
    slices.forEach((slice, index) => {
      if (slice.size) newest = Math.max(newest, candleTime + index * sliceMs);
    });
  }
  const prices = new Map(heatmap.prices.map((point) => [point.time, point] as const));
  const levels: LiquidityLevel[] = [];
  const open = new Map<number, LiquidityLevel & { strong: number; missed: number }>();
  const close = (level: LiquidityLevel & { strong: number; missed: number }, recorded: boolean) => {
    open.delete(level.row);
    if (level.strong < minSlices) return;
    const { strong: _strong, missed: _missed, ...result } = level;
    if (level.last >= newest - maxGap * sliceMs) {
      result.active = true;
    } else if (recorded) {
      const low = level.row * step;
      const high = low + step;
      let traded = false;
      for (let time = level.last; time <= level.last + (maxGap + 1) * sliceMs; time += sliceMs) {
        const point = prices.get(time);
        if (point && point.low < high && point.high >= low) traded = true;
      }
      result.outcome = traded ? "traded" : "pulled";
    }
    levels.push(result);
  };
  const first = Math.ceil(from / sliceMs) * sliceMs;
  for (let time = first; time < to; time += sliceMs) {
    const slice = sliceAt(time);
    if (!slice || !slice.size) {
      for (const level of [...open.values()]) close(level, false);
      continue;
    }
    for (const level of [...open.values()]) {
      const quantity = slice.get(level.row)?.[level.side] ?? 0;
      if (quantity >= threshold * keepShare) {
        level.last = time;
        level.max = Math.max(level.max, quantity);
        level.latest = quantity;
        level.strong += 1;
        level.missed = 0;
      } else {
        level.missed += 1;
        if (level.missed > maxGap) close(level, true);
      }
    }
    for (const [row, cell] of slice) {
      const quantity = Math.max(cell.bid, cell.ask);
      if (quantity < threshold || open.has(row)) continue;
      const side = cell.bid >= cell.ask ? "bid" : "ask";
      open.set(row, { row, side, start: time, last: time, max: quantity, latest: quantity, active: false, outcome: null, strong: 1, missed: 0 });
    }
  }
  // Levels still open at the end of the window: active if they reach the newest slice,
  // otherwise they continue beyond the window and their outcome is not known here.
  for (const level of [...open.values()]) {
    open.delete(level.row);
    if (level.strong < minSlices) continue;
    const { strong: _strong, missed: _missed, ...result } = level;
    result.active = level.last >= newest - maxGap * sliceMs;
    levels.push(result);
  }
  return levels;
}

/** Replace slices of the same time, keep everything else (heatmap live merge). */
export function mergeHeatmap(current: HeatmapResponse, incoming: HeatmapResponse): HeatmapResponse {
  const times = [...new Set([...current.slices.map((slice) => slice.time), ...incoming.slices.map((slice) => slice.time)])].sort(
    (left, right) => Date.parse(left) - Date.parse(right),
  );
  const indexOf = new Map(times.map((time, index) => [time, index] as const));
  const replaced = new Set(incoming.slices.map((slice) => slice.time));
  const snapshots = new Map(current.slices.map((slice) => [slice.time, slice] as const));
  for (const slice of incoming.slices) snapshots.set(slice.time, slice);
  const cells: HeatmapResponse["cells"] = [];
  for (const [index, price, bid, ask] of current.cells) {
    const time = current.slices[index]?.time;
    if (time && !replaced.has(time)) cells.push([indexOf.get(time) as number, price, bid, ask]);
  }
  for (const [index, price, bid, ask] of incoming.cells) {
    const time = incoming.slices[index]?.time;
    if (time) cells.push([indexOf.get(time) as number, price, bid, ask]);
  }
  const prices: NonNullable<HeatmapResponse["prices"]> = [];
  for (const [index, ...ohlc] of current.prices ?? []) {
    const time = current.slices[index]?.time;
    if (time && !replaced.has(time)) prices.push([indexOf.get(time) as number, ...ohlc]);
  }
  for (const [index, ...ohlc] of incoming.prices ?? []) {
    const time = incoming.slices[index]?.time;
    if (time) prices.push([indexOf.get(time) as number, ...ohlc]);
  }
  return { ...incoming, slices: times.map((time) => snapshots.get(time) ?? { time, snapshots: 0 }), cells, prices };
}

export type GroupedPrint = TapeTrade & { fills: number };

/**
 * Collapse consecutive tape prints with the same timestamp and side into one aggressive order
 * (summed size, volume-weighted price). Same rule as the API's large-order grouping.
 */
export function groupTape(trades: TapeTrade[]): GroupedPrint[] {
  const grouped: GroupedPrint[] = [];
  let notional = 0;
  for (const trade of trades) {
    const quantity = Number(trade.quantity);
    const price = Number(trade.price);
    const previous = grouped[grouped.length - 1];
    if (previous && previous.event_time === trade.event_time && previous.aggressor_side === trade.aggressor_side) {
      const total = Number(previous.quantity) + quantity;
      notional += price * quantity;
      previous.quantity = String(Number(total.toFixed(8)));
      previous.price = (notional / total).toFixed(2);
      previous.fills += 1;
    } else {
      notional = price * quantity;
      grouped.push({ ...trade, fills: 1 });
    }
  }
  return grouped;
}

const printKey = (print: TapeTrade) => `${Date.parse(print.event_time)}|${print.aggressor_side}`;

/** Streamed orders at or above `min`, merged with stored ones (same time and side = same order). */
export function filteredPrints(recent: GroupedPrint[], stored: GroupedPrint[], min: number, limit = 300): GroupedPrint[] {
  const byKey = new Map<string, GroupedPrint>();
  for (const print of stored) byKey.set(printKey(print), print);
  for (const print of recent) {
    if (Number(print.quantity) < min) continue;
    // A streamed order can still be short of fills that arrive in the next batch; the larger one is the more complete.
    const key = printKey(print);
    const known = byKey.get(key);
    if (!known || Number(print.quantity) > Number(known.quantity)) byKey.set(key, print);
  }
  return [...byKey.values()].sort((left, right) => Date.parse(right.event_time) - Date.parse(left.event_time)).slice(0, limit);
}

/** Merge large orders by (time, side), newest first. */
export function mergeLargeOrders(current: LargeOrder[], incoming: LargeOrder[]): LargeOrder[] {
  const byKey = new Map(current.map((order) => [`${order.event_time}|${order.aggressor_side}`, order] as const));
  for (const order of incoming) byKey.set(`${order.event_time}|${order.aggressor_side}`, order);
  return [...byKey.values()].sort((left, right) => Date.parse(right.event_time) - Date.parse(left.event_time));
}

export type DisplayGap = { start: number; end: number; offlineSeconds: number; outages: number };

/**
 * Join feed outages separated by brief reconnects (≤ bridgeSeconds) into one display block,
 * e.g. a sleeping machine that wakes for a few seconds every 15 minutes. Display only: the
 * offline total still counts just the outage time.
 */
export function mergeGapsForDisplay(gaps: FeedGap[], bridgeSeconds = 180): DisplayGap[] {
  const sorted = gaps
    .map((gap) => ({ start: Date.parse(gap.start), end: Date.parse(gap.end), seconds: gap.seconds }))
    .filter((gap) => Number.isFinite(gap.start) && Number.isFinite(gap.end))
    .sort((left, right) => left.start - right.start);
  const merged: DisplayGap[] = [];
  for (const gap of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && gap.start - previous.end <= bridgeSeconds * 1000) {
      previous.end = Math.max(previous.end, gap.end);
      previous.offlineSeconds += gap.seconds;
      previous.outages += 1;
    } else {
      merged.push({ start: gap.start, end: gap.end, offlineSeconds: gap.seconds, outages: 1 });
    }
  }
  return merged;
}

export const SIGNAL_LABELS: Record<SignalKind, { letter: string; name: string }> = {
  absorption: { letter: "A", name: "Absorption" },
  exhaustion: { letter: "E", name: "Exhaustion" },
  trapped_traders: { letter: "T", name: "Trapped traders" },
  liquidity_sweep: { letter: "S", name: "Liquidity sweep" },
  delta_divergence: { letter: "D", name: "Delta divergence" },
};

export function isSignalList(value: unknown): value is OrderFlowSignal[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof (item as OrderFlowSignal).kind === "string" &&
        typeof (item as OrderFlowSignal).time === "string" &&
        ((item as OrderFlowSignal).direction === "bullish" || (item as OrderFlowSignal).direction === "bearish"),
    )
  );
}

/**
 * Live merge: signals in the freshly fetched window (from `windowStart`) replace whatever was
 * there, because provisional signals on the forming bar can change or disappear. Older
 * signals are kept. Result is newest first.
 */
export function mergeSignals(current: OrderFlowSignal[], incoming: OrderFlowSignal[], windowStart: string): OrderFlowSignal[] {
  const cutoff = Date.parse(windowStart);
  return [...current.filter((signal) => Date.parse(signal.time) < cutoff), ...incoming].sort(
    (left, right) => Date.parse(right.time) - Date.parse(left.time) || left.kind.localeCompare(right.kind),
  );
}

/** Stable identity for a signal (the feed has no IDs): kind, direction, bar time and level. */
export const signalKey = (signal: OrderFlowSignal): string => `${signal.kind}|${signal.direction}|${signal.time}|${signal.price}`;

/** Signal kinds anchored to a price level that stays meaningful after the bar. */
export const LEVEL_KINDS: SignalKind[] = ["absorption", "liquidity_sweep", "trapped_traders"];

export function isMarketList(value: unknown): value is Market[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isMarketStatus(item) && typeof (item as Market).exchange === "string");
}

export function isAlertEvent(value: unknown): value is AlertEvent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AlertEvent>;
  return candidate.type === "alert" && typeof candidate.id === "string" && typeof candidate.message === "string";
}

export function isDataChanged(value: unknown): value is DataChanged {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DataChanged>;
  return candidate.type === "data_changed" && typeof candidate.exchange === "string" && typeof candidate.symbol === "string"
    && Number.isFinite(Date.parse(candidate.start ?? "")) && Number.isFinite(Date.parse(candidate.end ?? ""));
}

/** Whether a change touches a chart window that starts at `windowStart` (ms) and runs to now. */
export const changeTouchesWindow = (change: DataChanged, windowStart: number) => Date.parse(change.end) >= windowStart;

/** Replay speeds: market seconds per real second. */
export const REPLAY_SPEEDS = [1, 2, 5, 10, 30, 60, 120, 300] as const;

/**
 * API range for a replay at `clockMs`: `candles` bars, the last one being the bar the clock is
 * in, cut off at the clock (whole seconds, as the API resolves ranges). Returns null before
 * the first bar boundary is reachable.
 */
export function replayRange(clockMs: number, intervalSeconds: number, candles: number): { start: string; end: string } {
  const intervalMs = intervalSeconds * 1000;
  const end = Math.floor(clockMs / 1000) * 1000;
  const currentBar = Math.floor((end - 1) / intervalMs) * intervalMs;
  return { start: new Date(currentBar - (candles - 1) * intervalMs).toISOString(), end: new Date(end).toISOString() };
}

/** Advance a replay clock by `elapsedMs` of real time at `speed`, never past `limitMs`. */
export const advanceClock = (clockMs: number, elapsedMs: number, speed: number, limitMs: number): number =>
  Math.min(limitMs, clockMs + elapsedMs * speed);

/** Bars a replay fetch must cover to include every bar touched since `previousMs` (at least 2). */
export function barsSince(previousMs: number, clockMs: number, intervalSeconds: number): number {
  const intervalMs = intervalSeconds * 1000;
  return Math.max(2, Math.floor((clockMs - 1) / intervalMs) - Math.floor(previousMs / intervalMs) + 1);
}

/** A local datetime-local value ("YYYY-MM-DDTHH:mm") for a timestamp. */
export const toLocalInput = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
