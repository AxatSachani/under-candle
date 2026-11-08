/**
 * Illustrative market data for the website. Deterministic (seeded) so server and client
 * render the same numbers. Shaped like a real BTC perpetual: walls that persist, a price
 * that wanders between them, prints clustered around the price. Nothing here is live data.
 */

/** Small, fast seeded PRNG (mulberry32). */
export function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export const BASE_PRICE = 75_800;
export const ROW = 10;

/**
 * Mid price at normalised time t ∈ [0, 1): a sum of integer-frequency sines, so the path is
 * continuous when it wraps (the charts scroll forever). Returns rows from the centre.
 */
export function midRow(t: number): number {
  const tau = Math.PI * 2;
  return 9 * Math.sin(tau * t) + 4.5 * Math.sin(tau * 3 * t + 1.3) + 2.2 * Math.sin(tau * 7 * t + 0.4) + 0.9 * Math.sin(tau * 13 * t + 2.1);
}

type Wall = { row: number; from: number; to: number; size: number };

/** Persistent walls (rows from the centre, active over a slice of the loop). */
export const WALLS: Wall[] = (() => {
  const random = rng(7);
  const walls: Wall[] = [];
  for (let index = 0; index < 22; index += 1) {
    const from = random();
    walls.push({ row: Math.round((random() - 0.5) * 70), from, to: from + 0.08 + random() * 0.3, size: 0.55 + random() * 0.45 });
  }
  return walls;
})();

const inWindow = (t: number, wall: Wall) => {
  const span = wall.to - wall.from;
  const offset = (((t - wall.from) % 1) + 1) % 1;
  return offset < span;
};

/** Resting liquidity (0..1) at normalised time t and row offset from the centre. */
export function liquidityAt(t: number, row: number, noise = 0): number {
  const distance = Math.abs(row - midRow(t));
  // Liquidity thickens away from the touch, then thins out at the edges of the book.
  let value = 0.14 + 0.32 * (1 - Math.exp(-distance / 6)) * Math.exp(-distance / 34);
  for (const wall of WALLS) {
    if (inWindow(t, wall) && Math.abs(row - wall.row) < 1.2 && distance > 1.5) value += wall.size * (1 - Math.abs(row - wall.row) / 1.2);
  }
  // Orders inside the spread are taken.
  if (distance < 1.5) value *= distance / 1.5;
  return Math.max(0, Math.min(1, value + noise));
}

/** A width × height grid of liquidity (time along x, rows along y) as 0..255 bytes. */
export function liquidityGrid(width: number, height: number, seed = 3): Uint8Array<ArrayBuffer> {
  const random = rng(seed);
  const data = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let y = 0; y < height; y += 1) {
    const row = (y / (height - 1) - 0.5) * 80;
    for (let x = 0; x < width; x += 1) {
      const value = liquidityAt(x / width, row, (random() - 0.5) * 0.06);
      const index = (y * width + x) * 4;
      data[index] = Math.round(value * 255);
      data[index + 1] = data[index];
      data[index + 2] = data[index];
      data[index + 3] = 255;
    }
  }
  return data;
}

export type Print = { side: "BUY" | "SELL"; price: number; size: number; time: string };

export function prints(count: number, seed = 11): Print[] {
  const random = rng(seed);
  const list: Print[] = [];
  let price = 75_812.4;
  for (let index = 0; index < count; index += 1) {
    price = Math.round((price + (random() - 0.5) * 6) * 10) / 10;
    const big = random() > 0.86;
    const size = big ? 2 + random() * 40 : random() * 1.8;
    const seconds = 13 * 3600 + 22 * 60 + index * 3;
    const time = `${String(Math.floor(seconds / 3600)).padStart(2, "0")}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
    list.push({ side: random() > 0.5 ? "BUY" : "SELL", price, size: Math.round(size * 1000) / 1000, time });
  }
  return list;
}

export type FootprintRow = { price: number; bid: number; ask: number; poc?: boolean; imbalance?: "bid" | "ask" };
export type FootprintCandle = { open: number; close: number; high: number; low: number; rows: FootprintRow[]; delta: number; volume: number };

/** Footprint candles: bid × ask volume per $10 row, POC and diagonal imbalances marked. */
export function footprintCandles(count: number, seed = 5): FootprintCandle[] {
  const random = rng(seed);
  const candles: FootprintCandle[] = [];
  let open = BASE_PRICE;
  for (let index = 0; index < count; index += 1) {
    const drift = (random() - 0.48) * 60;
    const close = Math.round((open + drift) / ROW) * ROW;
    const high = Math.max(open, close) + Math.round(random() * 3) * ROW;
    const low = Math.min(open, close) - Math.round(random() * 3) * ROW;
    const rows: FootprintRow[] = [];
    for (let price = high; price >= low; price -= ROW) {
      const centre = 1 - Math.abs(price - (open + close) / 2) / Math.max(ROW, high - low);
      const weight = 4 + centre * 60 * (0.4 + random());
      const buyShare = close >= open ? 0.5 + random() * 0.3 : 0.2 + random() * 0.3;
      rows.push({ price, bid: Math.round(weight * (1 - buyShare) * 10) / 10, ask: Math.round(weight * buyShare * 10) / 10 });
    }
    // POC: the busiest row. Imbalance: diagonal 3:1 (ask vs the bid one row below).
    let poc = rows[0];
    for (const row of rows) if (row.bid + row.ask > poc.bid + poc.ask) poc = row;
    poc.poc = true;
    rows.forEach((row, position) => {
      const below = rows[position + 1];
      if (below && row.ask >= below.bid * 3 && row.ask > 8) row.imbalance = "ask";
      else if (below && below.bid >= row.ask * 3 && below.bid > 8) below.imbalance = "bid";
    });
    const volume = rows.reduce((sum, row) => sum + row.bid + row.ask, 0);
    const delta = rows.reduce((sum, row) => sum + row.ask - row.bid, 0);
    candles.push({ open, close, high, low, rows, delta: Math.round(delta * 10) / 10, volume: Math.round(volume * 10) / 10 });
    open = close;
  }
  return candles;
}

/** Cumulative equity (R multiples) of an illustrative backtest. */
export function equityCurve(points: number, seed = 21): number[] {
  const random = rng(seed);
  const curve: number[] = [0];
  for (let index = 1; index < points; index += 1) {
    const win = random() < 0.56;
    curve.push(Math.round((curve[index - 1] + (win ? 1.6 * (0.6 + random() * 0.8) : -1)) * 100) / 100);
  }
  return curve;
}

export const SAMPLE_SIGNALS = [
  { kind: "Absorption", letter: "A", direction: "bullish", price: "75,300", text: "256 BTC of selling absorbed at the low; bar closed 71% of its range away" },
  { kind: "Liquidity sweep", letter: "S", direction: "bearish", price: "76,180", text: "Swept the 76,170 high, took resting stops and closed back inside" },
  { kind: "Trapped traders", letter: "T", direction: "bullish", price: "75,520", text: "Aggressive sellers trapped below 75,530 as price reversed" },
  { kind: "Exhaustion", letter: "E", direction: "bearish", price: "76,040", text: "Buying dried up at the high: 0.4 BTC on the top row" },
  { kind: "Delta divergence", letter: "D", direction: "bullish", price: "75,410", text: "New low with positive delta: the push lacks aggressive sellers" },
] as const;

/** The site's heatmap palette (same as the hero terrain): deep navy → blue → cyan → gold → white. */
export function heatColor(value: number): string {
  const stops: [number, number[]][] = [[0, [6, 9, 18]], [0.3, [12, 42, 104]], [0.58, [32, 158, 245]], [0.82, [247, 196, 66]], [1, [255, 248, 224]]];
  const t = Math.max(0, Math.min(1, value));
  for (let index = 1; index < stops.length; index += 1) {
    const [end, to] = stops[index];
    if (t <= end) {
      const [start, from] = stops[index - 1];
      const f = (t - start) / (end - start);
      return `rgb(${from.map((channel, c) => Math.round(channel + (to[c] - channel) * f)).join(",")})`;
    }
  }
  return "rgb(255,248,224)";
}
