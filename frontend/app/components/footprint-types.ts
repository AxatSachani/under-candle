export type FootprintRow = {
  price: string;
  bid: string;
  ask: string;
  delta: string;
  volume: string;
  buy_imbalance: boolean;
  sell_imbalance: boolean;
  buy_stacked: boolean;
  sell_stacked: boolean;
  is_poc: boolean;
};

export type FootprintBar = {
  time: string;
  open: string | null;
  high: string | null;
  low: string | null;
  close: string | null;
  trades: number;
  /** Cumulative ask − bid delta from session start through the end of this bar. */
  session_cvd?: string | null;
  session_start?: string;
  rows: FootprintRow[];
  volume: string;
  delta: string;
  poc: string | null;
  vah: string | null;
  val: string | null;
};

export type SessionProfile = {
  start: string;
  end: string;
  /** Trades are included up to here (exclusive); equals `end` once the session is over. */
  covered_end?: string;
  complete?: boolean;
  rows: FootprintRow[];
  volume: string;
  poc: string | null;
  vah: string | null;
  val: string | null;
};

export type FootprintResponse = {
  symbol: string;
  interval: string;
  display_aggregation: string;
  bars: FootprintBar[];
  session_profiles: SessionProfile[];
};

export type FootprintView = "hybrid" | "cluster";

export type BookLevel = [price: string, quantity: string];

export type BookSnapshot = {
  type: "book";
  event_time: string;
  symbol: string;
  bids: BookLevel[];
  asks: BookLevel[];
};

export type TapeTrade = {
  type?: "trade";
  event_time: string;
  price: string;
  quantity: string;
  aggressor_side: "BUY" | "SELL";
};

export type HeatmapResponse = {
  interval: string;
  display_aggregation: string;
  slice_seconds: number;
  slices: { time: string; snapshots: number }[];
  /** [slice index, price row, mean resting bid, mean resting ask] */
  cells: [number, string, string, string][];
};

/** Fills sharing an event time and aggressor side, summed (the feed has no order IDs). */
export type LargeOrder = {
  event_time: string;
  aggressor_side: "BUY" | "SELL";
  quantity: string;
  vwap: string;
  low: string;
  high: string;
  fills: number;
};

export type FeedGap = { start: string; end: string; seconds: number };

export type SignalKind = "absorption" | "exhaustion" | "trapped_traders" | "liquidity_sweep" | "delta_divergence";

/** A Phase 4 order-flow signal (descriptive; see backend/app/signals.py for the rules). */
export type OrderFlowSignal = {
  kind: SignalKind;
  direction: "bullish" | "bearish";
  time: string;
  origin_time: string | null;
  price: string;
  zone_low: string | null;
  zone_high: string | null;
  provisional: boolean;
  summary: string;
  evidence: Record<string, unknown>;
  book: { available: boolean; side?: string; resting_at_level?: string; mean_resting_row?: string; wall?: boolean } | null;
  mtf: {
    higher_seconds: number;
    previous_delta: string | null;
    delta_before_signal: string;
    flow_agreement: "with" | "against" | "neutral" | "unknown";
    current_agreement: "with" | "against" | "neutral" | "unknown";
  } | null;
};
