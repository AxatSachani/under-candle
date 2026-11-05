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
