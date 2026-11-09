import type { FootprintBar, FootprintRow, TapeTrade } from "./footprint-types";

/**
 * The forming bar, kept current from the trade stream between server snapshots.
 *
 * The server's /footprint/live snapshot says which trades it already counts (`last_trade_id`,
 * read in the same query as the numbers). Streamed trades with a higher ID are added here, so
 * nothing is counted twice or missed. Amounts are exact integers in 1e-8 units, like the server's
 * Decimal arithmetic; imbalance, stacked, POC and value-area rules are ported one to one from
 * backend/app/footprint.py (tests/live-bar.test.ts checks them against Python's output).
 * VWAP moments are floats, as on the server.
 */

const SCALE = 100_000_000;

/** Exact 1e-8 units of a decimal string ("101234.5" → 10123450000000). */
export function decimalUnits(text: string): number {
  const match = /^(-?)(\d+)(?:\.(\d{0,8}))?$/.exec(text.trim());
  if (!match) throw new Error(`not a decimal with at most 8 places: ${text}`);
  const [, sign, whole, fraction = ""] = match;
  const units = Number(whole) * SCALE + Number(fraction.padEnd(8, "0"));
  if (!Number.isSafeInteger(units)) throw new Error(`decimal out of range: ${text}`);
  return sign ? -units : units;
}

/** Units back to the server's decimal string (Python format(Decimal.normalize(), "f")). */
export function unitsString(units: number): string {
  const negative = units < 0;
  const absolute = Math.abs(units);
  const whole = Math.floor(absolute / SCALE);
  const fraction = String(absolute % SCALE).padStart(8, "0").replace(/0+$/, "");
  const text = fraction ? `${whole}.${fraction}` : String(whole);
  return negative && absolute !== 0 ? `-${text}` : text;
}

/** A positive decimal ratio as an exact fraction ("2.5" → [25, 10]). */
function fraction(text: string): [number, number] {
  const [whole, decimals = ""] = text.split(".");
  const denominator = 10 ** decimals.length;
  return [Number(whole) * denominator + Number(decimals || 0), denominator];
}

/** Python's datetime.isoformat() for a UTC time on whole seconds: "2026-01-01T10:05:00+00:00". */
export function isoSeconds(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}+00:00`;
}

export type LiveSnapshot = {
  bar: FootprintBar;
  bar_end: string;
  last_trade_id: number | null;
  session: { delta_before: string; moments: [number, number, number] };
  calculation: { imbalance_ratio: string; stacked_minimum: number; value_area_percent: string };
};

export function isLiveSnapshot(value: unknown): value is LiveSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<LiveSnapshot>;
  return (
    !!candidate.bar && typeof candidate.bar.time === "string" && Array.isArray(candidate.bar.rows) &&
    typeof candidate.bar_end === "string" && (candidate.last_trade_id === null || typeof candidate.last_trade_id === "number") &&
    !!candidate.session && typeof candidate.session.delta_before === "string" && Array.isArray(candidate.session.moments) &&
    !!candidate.calculation && typeof candidate.calculation.imbalance_ratio === "string"
  );
}

export type LiveTrade = { id: number; time: number; priceUnits: number; quantityUnits: number; buy: boolean; price: number; quantity: number };

/** A streamed trade in exact units, or null without a trade ID (it cannot be placed safely). */
export function liveTrade(trade: TapeTrade): LiveTrade | null {
  if (typeof trade.id !== "number") return null;
  return {
    id: trade.id,
    time: Date.parse(trade.event_time),
    priceUnits: decimalUnits(trade.price),
    quantityUnits: decimalUnits(trade.quantity),
    buy: trade.aggressor_side === "BUY",
    price: Number(trade.price),
    quantity: Number(trade.quantity),
  };
}

export type LiveBar = {
  time: string;
  start: number;
  end: number;
  sessionStart: string | undefined;
  stepUnits: number;
  ratio: [number, number];
  stackedMinimum: number;
  valueArea: [number, number];
  /** Highest trade ID included (the snapshot's, then each added trade's). */
  lastTradeId: number;
  rows: Map<number, { bid: number; ask: number }>;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  trades: number;
  deltaBefore: number;
  moments: [number, number, number];
};

export function liveBarFromSnapshot(snapshot: LiveSnapshot, stepUnits: number): LiveBar {
  const { bar } = snapshot;
  const rows = new Map<number, { bid: number; ask: number }>();
  for (const row of bar.rows) rows.set(decimalUnits(row.price), { bid: decimalUnits(row.bid), ask: decimalUnits(row.ask) });
  const units = (value: string | null) => (value === null ? null : decimalUnits(value));
  return {
    time: bar.time,
    start: Date.parse(bar.time),
    end: Date.parse(snapshot.bar_end),
    sessionStart: bar.session_start,
    stepUnits,
    ratio: fraction(snapshot.calculation.imbalance_ratio),
    stackedMinimum: snapshot.calculation.stacked_minimum,
    valueArea: fraction(snapshot.calculation.value_area_percent),
    lastTradeId: snapshot.last_trade_id ?? 0,
    rows,
    open: units(bar.open),
    high: units(bar.high),
    low: units(bar.low),
    close: units(bar.close),
    trades: bar.trades,
    deltaBefore: decimalUnits(snapshot.session.delta_before),
    moments: [...snapshot.session.moments] as [number, number, number],
  };
}

/**
 * The bar that follows `previous` when the stream crosses its end, before the server's snapshot
 * of it arrives. The session carries over (same session start), so CVD and VWAP continue.
 */
export function nextLiveBar(previous: LiveBar, start: number, sessionStart: string | undefined): LiveBar {
  const sameSession = sessionStart === previous.sessionStart;
  const deltaBefore = sameSession ? previous.deltaBefore + barDelta(previous) : 0;
  const length = previous.end - previous.start;
  return {
    ...previous,
    time: isoSeconds(start),
    start,
    end: start + length,
    sessionStart,
    rows: new Map(),
    open: null,
    high: null,
    low: null,
    close: null,
    trades: 0,
    deltaBefore,
    moments: sameSession ? previous.moments : [0, 0, 0],
  };
}

function barDelta(bar: LiveBar): number {
  let delta = 0;
  for (const row of bar.rows.values()) delta += row.ask - row.bid;
  return delta;
}

/**
 * Add one streamed trade. Returns false (and changes nothing) for a trade the bar already
 * counts (ID at or below the watermark) or one outside the bar's time range.
 */
export function addTrade(bar: LiveBar, trade: LiveTrade): boolean {
  if (trade.id <= bar.lastTradeId || trade.time < bar.start || trade.time >= bar.end) return false;
  const bucket = Math.floor(trade.priceUnits / bar.stepUnits) * bar.stepUnits;
  const row = bar.rows.get(bucket) ?? { bid: 0, ask: 0 };
  if (trade.buy) row.ask += trade.quantityUnits;
  else row.bid += trade.quantityUnits;
  bar.rows.set(bucket, row);
  // IDs follow trade order (Binance aggregate IDs rise with time), so the newest is the close.
  if (bar.open === null) bar.open = trade.priceUnits;
  bar.high = bar.high === null ? trade.priceUnits : Math.max(bar.high, trade.priceUnits);
  bar.low = bar.low === null ? trade.priceUnits : Math.min(bar.low, trade.priceUnits);
  bar.close = trade.priceUnits;
  bar.trades += 1;
  bar.lastTradeId = trade.id;
  bar.moments = [bar.moments[0] + trade.quantity, bar.moments[1] + trade.price * trade.quantity, bar.moments[2] + trade.price * trade.price * trade.quantity];
  return true;
}

type Level = { price: number; bid: number; ask: number };

/** True for every member of a run of at least `minimum` consecutive true flags (footprint._stacked_flags). */
function stackedFlags(flags: boolean[], minimum: number): boolean[] {
  const stacked = new Array<boolean>(flags.length).fill(false);
  let runStart: number | null = null;
  for (let index = 0; index <= flags.length; index += 1) {
    const active = index < flags.length && flags[index];
    if (active && runStart === null) runStart = index;
    else if (!active && runStart !== null) {
      if (index - runStart >= minimum) stacked.fill(true, runStart, index);
      runStart = null;
    }
  }
  return stacked;
}

/** POC, VAH, VAL by outward expansion from the POC (footprint.calculate_value_area). */
function valueArea(levels: Level[], [numerator, denominator]: [number, number]): [number | null, number | null, number | null] {
  if (!levels.length) return [null, null, null];
  const volume = (index: number) => levels[index].bid + levels[index].ask;
  // Highest volume; the lowest price wins ties.
  let poc = 0;
  for (let index = 1; index < levels.length; index += 1) if (volume(index) > volume(poc)) poc = index;
  const total = levels.reduce((sum, level) => sum + level.bid + level.ask, 0);
  if (total <= 0) return [null, null, null];
  let low = poc;
  let high = poc;
  let included = volume(poc);
  // included < total × share, compared exactly as integers.
  while (included * denominator < total * numerator && (low > 0 || high < levels.length - 1)) {
    const lower = low > 0 ? volume(low - 1) : -1;
    const upper = high < levels.length - 1 ? volume(high + 1) : -1;
    if (lower >= upper) {
      low -= 1;
      included += volume(low);
    } else {
      high += 1;
      included += volume(high);
    }
  }
  return [levels[poc].price, levels[high].price, levels[low].price];
}

/** The bar in the server's response shape (footprint.build_bar + api.serialize_bar). */
export function liveBarToFootprint(bar: LiveBar): FootprintBar {
  const levels: Level[] = [...bar.rows.entries()].map(([price, row]) => ({ price, bid: row.bid, ask: row.ask })).sort((left, right) => left.price - right.price);
  const byPrice = new Map(levels.map((level) => [level.price, level] as const));
  const [numerator, denominator] = bar.ratio;
  const buy = levels.map((level) => {
    const lower = byPrice.get(level.price - bar.stepUnits);
    return lower !== undefined && lower.bid > 0 && level.ask * denominator >= lower.bid * numerator;
  });
  const sell = levels.map((level) => {
    const upper = byPrice.get(level.price + bar.stepUnits);
    return upper !== undefined && upper.ask > 0 && level.bid * denominator >= upper.ask * numerator;
  });
  const buyStacked = stackedFlags(buy, bar.stackedMinimum);
  const sellStacked = stackedFlags(sell, bar.stackedMinimum);
  const [poc, vah, val] = valueArea(levels, bar.valueArea);
  let volume = 0;
  let delta = 0;
  const rows: FootprintRow[] = levels.map((level, index) => {
    volume += level.bid + level.ask;
    delta += level.ask - level.bid;
    return {
      price: unitsString(level.price),
      bid: unitsString(level.bid),
      ask: unitsString(level.ask),
      delta: unitsString(level.ask - level.bid),
      volume: unitsString(level.bid + level.ask),
      buy_imbalance: buy[index],
      sell_imbalance: sell[index],
      buy_stacked: buyStacked[index],
      sell_stacked: sellStacked[index],
      is_poc: poc !== null && level.price === poc,
    };
  });
  const [sessionVolume, weighted, squared] = bar.moments;
  const vwap = sessionVolume > 0 ? weighted / sessionVolume : null;
  const units = (value: number | null) => (value === null ? null : unitsString(value));
  return {
    time: bar.time,
    session_cvd: unitsString(bar.deltaBefore + delta),
    open: units(bar.open),
    high: units(bar.high),
    low: units(bar.low),
    close: units(bar.close),
    trades: bar.trades,
    rows,
    volume: unitsString(volume),
    delta: unitsString(delta),
    poc: units(poc),
    vah: units(vah),
    val: units(val),
    session_start: bar.sessionStart,
    vwap: vwap === null ? null : vwap.toFixed(2),
    vwap_sd: vwap === null ? null : Math.sqrt(Math.max(0, squared / sessionVolume - vwap * vwap)).toFixed(2),
  };
}

/**
 * Whether two builds of a candle agree on everything exact (rows, flags, OHLC, counts, CVD).
 * VWAP is a float sum whose order differs between the two, so it may differ by a cent.
 */
export function sameCandle(left: FootprintBar, right: FootprintBar): boolean {
  const exact = (bar: FootprintBar) => JSON.stringify([bar.time, bar.rows, bar.open, bar.high, bar.low, bar.close, bar.trades, bar.volume, bar.delta, bar.poc, bar.vah, bar.val, bar.session_cvd]);
  const cents = (value: string | null | undefined) => (value == null ? null : Math.round(Number(value) * 100));
  const near = (a: string | null | undefined, b: string | null | undefined) => (cents(a) === null || cents(b) === null ? a == b : Math.abs(cents(a)! - cents(b)!) <= 1);
  return exact(left) === exact(right) && near(left.vwap, right.vwap) && near(left.vwap_sd, right.vwap_sd);
}
