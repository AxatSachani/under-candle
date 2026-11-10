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
  /** Session VWAP of exact trade prices at bar close, and its volume-weighted deviation. */
  vwap?: string | null;
  vwap_sd?: string | null;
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
  /** The exchange's sequential trade ID (live stream); used to extend the forming bar exactly. */
  id?: number | null;
  event_time: string;
  price: string;
  quantity: string;
  aggressor_side: "BUY" | "SELL";
};

export type HeatmapResponse = {
  interval: string;
  display_aggregation: string;
  slice_seconds: number;
  /** Which order book data the cells come from (full depth or top levels). */
  depth_limit?: string;
  /** `full`: the slice comes from the full-depth book (else only the top levels). */
  slices: { time: string; snapshots: number; full?: boolean }[];
  /** [slice index, price row, mean resting bid, mean resting ask] */
  cells: [number, string, string, string][];
  /** Traded price per slice with trades: [slice index, open, high, low, close]. */
  prices?: [number, string, string, string, string][];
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

/** No order book snapshots for a while. `trades_complete`: trades were recovered by ID (Binance); null = unknown. */
export type FeedGap = { start: string; end: string; seconds: number; trades_complete?: boolean | null };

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

/** A recorded market (GET /api/v1/markets); `exchange` selects it in every API call. */
/** Stored history of a market changed between start and end (for example a backfill of missed trades). */
export type DataChanged = { type: "data_changed"; exchange: string; symbol: string; start: string; end: string; reason: string };

export type Market = {
  provider: string;
  label: string;
  exchange: string;
  symbol: string;
  price_tick: string;
  price_tick_verified: boolean;
  trade_ids: boolean;
  depth_levels: number;
  book_interval_ms: number;
  display_aggregations: string[];
  display_aggregation_default: string;
};

export type AlertRuleType = "price" | "large_order" | "signal" | "bar_delta" | "feed";

export type AlertRule = {
  id: string;
  version: number;
  type: AlertRuleType;
  name: string;
  enabled: boolean;
  exchange: string;
  /** Absent on rules saved before several markets were recorded (they are BTCUSDT's). */
  symbol?: string;
  repeat: "once" | "every";
  cooldown_seconds: number;
  price?: string;
  direction?: "above" | "below" | "cross";
  min_quantity?: string;
  side?: string;
  interval?: string;
  aggregation?: string;
  kinds?: SignalKind[];
  directions?: ("bullish" | "bearish")[];
  mtf_filter?: "any" | "with" | "not_against";
  /** The signal thresholds the rule fires on ("" = the defaults). */
  tuning?: string;
  threshold?: string;
  stale_seconds?: number;
};

export type AlertEvent = {
  type: "alert";
  id: string;
  rule_id: string;
  rule_name: string;
  kind: AlertRuleType;
  exchange: string;
  symbol?: string;
  fired_at: string;
  event_time: string;
  message: string;
  details: Record<string, unknown>;
};

/** The live book grouped into display rows of `row_size` (full depth for rows of $1 and up). */
export type BookRows = {
  type?: "book_rows";
  row_size: string;
  event_time: string;
  bids: BookLevel[];
  asks: BookLevel[];
  source?: string;
};
