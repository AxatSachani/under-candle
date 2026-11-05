import type { FootprintBar, FootprintResponse, FootprintRow, SessionProfile } from "./footprint-types";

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
  cvd: number;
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

export function indexBars(bars: FootprintBar[], step: number): IndexedBar[] {
  let cvd = 0;
  return bars.map((bar) => {
    const { parsed, maxSide, maxVolume } = parseRows(bar.rows, step);
    const delta = toNumber(bar.delta) ?? 0;
    cvd += delta;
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
      cvd,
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

/**
 * Range for a historical footprint: `candles` bars ending at a local `YYYY-MM-DDTHH:mm`
 * time (from a datetime-local input). The end is aligned down to a bar boundary and is
 * exclusive, matching the API.
 */
export function historicalRange(localEnd: string, intervalSeconds: number, candles: number): { start: string; end: string } {
  const endMs = new Date(localEnd).getTime();
  if (!Number.isFinite(endMs)) throw new Error(`Invalid range end: ${localEnd}`);
  const intervalMs = intervalSeconds * 1000;
  const alignedEnd = Math.floor(endMs / intervalMs) * intervalMs;
  return {
    start: new Date(alignedEnd - candles * intervalMs).toISOString(),
    end: new Date(alignedEnd).toISOString(),
  };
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
