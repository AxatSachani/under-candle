"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertsPanel, type AlertDraft } from "../components/alerts-panel";
import { DepthChart } from "../components/depth-chart";
import { DepthLadder } from "../components/depth-ladder";
import { DEPTH_BAND, FootprintCanvas, LEVEL_SWINGS, LIQUIDITY_STYLES, type ChartView, type LevelSwing, type LiquidityStyle, type PaneKind } from "../components/footprint-canvas";
import { Popover } from "../components/popover";
import { FeedHealth, measureClock } from "../components/feed-health";
import { LiveHealth } from "../components/live-health";
import { CommandPalette, ShortcutsDialog, modifierKey } from "../components/command-palette";
import { typingInto, type Command } from "../components/command-search";
import { parseDrawings, type Drawing } from "../components/drawings";
import { Tour, tourSeen, type TourStep } from "../components/tour";
import { WorkspaceMenu } from "../components/workspace-menu";
import { Channel, type CrosshairEvent, type TradeBatch } from "../components/chart-link";
import { SecondChart, type SplitChart } from "../components/second-chart";
import { DAY_MS, parseRangeProfile, priorSessionLevels, sessionDayOf, type RangeProfile } from "../components/range-profiles";
import { useRangeProfiles } from "../components/use-range-profiles";
import { isTuningText, tuningLabel, type Tunable } from "../components/signal-tuning";
import { SignalTuningDialog, loadTunables } from "../components/signal-tuning-dialog";
import { addPulledWalls, mergePulledWalls, parseLivePulledWall, parsePulledWalls, type PulledWall, type PulledWalls } from "../components/pulled-walls";
import { addLiquidation, mergeLiquidations, mergeSpotPerp, openInterestSeries, parseDerivatives, parseLiquidations, parseLiveDerivatives, parseLiveLiquidation, parseSpotPerp, spotPerpSeries, type Derivatives, type LiquidationOrder, type Liquidations, type LiveDerivatives, type SpotPerp } from "../components/derivatives-data";
import { FundingStat } from "../components/funding-stat";
import { currentWorkspace, parseWorkspaces, saveWorkspace, type Workspace } from "../components/workspaces";
import { addTrade, decimalUnits, isLiveSnapshot, isoSeconds, liveBarFromSnapshot, liveBarToFootprint, liveTrade, nextLiveBar, sameCandle, type LiveBar, type LiveTrade } from "../components/live-bar";
import { HELP, tip } from "../components/help-text";
import {
  REPLAY_SPEEDS,
  advanceClock,
  barsSince,
  findNakedPocs,
  formatQuantity,
  indexHeatmap,
  indexProfile,
  isAlertEvent,
  isBookRows,
  isBookSnapshot,
  isDataChanged,
  changeTouchesWindow,
  isFootprintResponse,
  isHeatmapResponse,
  isMarketList,
  isSignalList,
  isTapeTrade,
  mergeBars,
  mergeHeatmap,
  mergeLargeOrders,
  mergeSignals,
  mergeTape,
  replayRange,
  rowSizeLabel,
  rowsToBook,
  signalKey,
  toLocalInput,
} from "../components/footprint-data";
import type {
  AlertEvent,
  AlertRule,
  BookRows,
  BookSnapshot,
  DataChanged,
  FeedGap,
  FootprintResponse,
  FootprintView,
  HeatmapResponse,
  LargeOrder,
  Market,
  OrderFlowSignal,
  SignalKind,
  TapeTrade,
} from "../components/footprint-types";
import { SignalList } from "../components/signal-list";
import { UserMenu } from "../components/user-menu";
import { ApiError, apiFetch, apiJson, failureMessage, wsUrl } from "../lib/api";
import { TimeAndSales } from "../components/time-and-sales";

// Book snapshots arrive several times a second; the footprint must not re-render for them.
const Footprint = memo(FootprintCanvas);
const EMPTY_ORDERS: LargeOrder[] = [];
const EMPTY_LEVELS: { price: number; from: number; label: string }[] = [];

const DEFAULT_EXCHANGE = "BINANCE_USDM";
const DEFAULT_SYMBOL = "BTCUSDT";
const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h"] as const;
const INTERVAL_SECONDS: Record<(typeof INTERVALS)[number], number> = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600 };
const HISTORY = ["50", "100", "200"] as const;
// The whole window is read when the chart opens, when the tab comes back, after a reconnect,
// when the server announces that stored history in it changed (a backfill: "data_changed" on
// the stream), and every FULL_RESYNC_MS as a safety net. Closed bars do not change otherwise, so
// in between only the newest RECENT_REFRESH_CANDLES bars and the session profile are re-read,
// every RECENT_REFRESH_MS. The forming candle is kept current from the trade stream
// (components/live-bar.ts): its server snapshot is re-read every LIVE_SEED_MS, and each candle is
// read back once just after it closes. A backend without /footprint/live gets the old polling
// of the newest candles.
const RECENT_REFRESH_MS = 60_000;
const RECENT_REFRESH_CANDLES = 3;
const FULL_RESYNC_MS = 15 * 60_000;
const LIVE_SEED_MS = 30_000;
// A data_changed announcement reloads after this pause, so a backfill finishing range by range
// (several announcements) costs one reload.
const CHANGED_RELOAD_DELAY_MS = 1_000;
const LEGACY_LIVE_REFRESH_MS = 2_000;
const LIVE_CANDLES = 2;
// Trades reach storage in batches (the recorder writes once a second): read a closed candle
// back this long after it closes.
const BAR_CLOSE_DELAY_MS = 2_500;
// Big trades and signals are re-read this often while live (and whenever a candle closes).
const OVERLAY_REFRESH_MS = 10_000;
// The heatmap is fetched only while it is drawn (liquidity view or book-depth pane).
const HEATMAP_REFRESH_MS = 5_000;
// Single streamed messages are applied to the page at most this often (batches immediately).
const STREAM_FLUSH_MS = 100;
// Streamed trades kept for re-applying onto a newer snapshot of the forming candle.
const MAX_BUFFERED_TRADES = 50_000;
// A replay advances its clock and re-reads the bars it touched this often.
const REPLAY_TICK_MS = 500;
// Gaps are re-read every this many replay frames.
const REPLAY_GAP_EVERY = 10;
const TAPE_LIMIT = 300;
const TOAST_MS = 10_000;
// v2: new defaults ($10 rows, heatmap off, delta + CVD panes); older saves are not migrated.
const SETTINGS_KEY = "orderflow.terminal.settings.v2";
const PANE_KINDS: PaneKind[] = ["delta", "volume", "cvd", "spot", "depth", "liq", "oi"];
// Rows per side of the grouped book (ladder, depth chart, book strip).
const BOOK_ROW_COUNT = 60;
const BIG_TRADE_OPTIONS = ["off", "0.5", "1", "2", "5", "10", "25", "50", "100", "250"] as const;
const SIGNAL_KINDS: SignalKind[] = ["absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"];

type BigTrades = (typeof BIG_TRADE_OPTIONS)[number];
// Binance BTCUSDT prints thousands of 1 BTC fills a day; 10 BTC keeps bubbles meaningful. Other
// markets trade in other units, so their big trades start off until a threshold is chosen.
const DEFAULT_BIG_TRADES: BigTrades = "10";
const defaultBigTrades = (symbol: string): BigTrades => (symbol === DEFAULT_SYMBOL ? DEFAULT_BIG_TRADES : "off");
/** BTCUSDT -> BTC: the unit quantities are counted in. */
const baseAsset = (symbol: string) => symbol.replace(/(USDT|USDC|BUSD|USD)$/, "") || symbol;

type Settings = {
  exchange: string;
  symbol: string;
  interval: (typeof INTERVALS)[number];
  aggregation: string;
  history: (typeof HISTORY)[number];
  view: FootprintView;
  /** Footprint (traded volume per row) or liquidity map (resting orders over time). */
  chartView: ChartView;
  /** Liquidity-map brightness (upper cut-off). */
  brightness: number;
  liquidityStyle: LiquidityStyle;
  /** Liquidity-map lower cut-off, percent of full scale. */
  liquidityFilter: number;
  /** Levels style: bars each side of a swing high or low. */
  levelSwing: LevelSwing;
  /** Big-trade threshold per market (typical order sizes differ by venue). */
  bigTrades: Record<string, BigTrades>;
  showSignals: boolean;
  /** Absorption is its own layer (off by default), on either view. */
  showAbsorption: boolean;
  signalKinds: SignalKind[];
  notify: { sound: boolean; desktop: boolean };
  /** The signal thresholds (canonical tuning string, "" = the defaults); not part of layouts. */
  signalTuning: string;
  panes: PaneKind[];
  statsTable: boolean;
  showBook: boolean;
  showProfile: boolean;
  showVwap: boolean;
  showNakedPocs: boolean;
  /** Liquidation markers on the chart. */
  showLiquidations: boolean;
  /** Pulled-wall markers on the chart. */
  showPulledWalls: boolean;
  /** The prior session's POC and value area as lines. */
  showPriorSession: boolean;
  /** The second chart beside the main one (null: one chart). */
  split: SplitChart | null;
  /** Saved layouts, and the one applied last (null: none). */
  workspaces: Workspace<Layout>[];
  workspace: string | null;
};

// What a saved layout ("workspace") holds: the market and how it is drawn. Alert sounds and the
// per-market big-trade thresholds are preferences, kept outside layouts.
const LAYOUT_KEYS = [
  "exchange", "symbol", "interval", "aggregation", "history", "view", "chartView", "brightness", "liquidityStyle", "liquidityFilter", "levelSwing",
  "showSignals", "showAbsorption", "signalKinds", "panes", "statsTable", "showBook", "showProfile", "showVwap", "showNakedPocs", "showLiquidations", "showPulledWalls", "showPriorSession", "split",
] as const;
type Layout = Pick<Settings, (typeof LAYOUT_KEYS)[number]>;
const pickLayout = (settings: Settings): Layout => Object.fromEntries(LAYOUT_KEYS.map((key) => [key, settings[key]])) as Layout;
/** A stored layout, each field validated like the settings themselves. */
const parseLayout = (raw: unknown): Layout => pickLayout(parseSettings(raw as Partial<Settings>));

/** "ETH · 1h · Footprint · $1 rows": a saved layout at a glance. */
const describeLayout = (layout: Layout) =>
  `${baseAsset(layout.symbol)} · ${layout.interval} · ${layout.chartView === "liquidity" ? `Liquidity map (${LIQUIDITY_STYLES[layout.liquidityStyle].name})` : "Footprint"} · ${rowSizeLabel(layout.aggregation)} rows`;

const DEFAULT_SETTINGS: Settings = {
  exchange: DEFAULT_EXCHANGE, symbol: DEFAULT_SYMBOL, interval: "5m", aggregation: "10", history: "100", view: "cluster", chartView: "footprint", brightness: 25, liquidityStyle: "heat", liquidityFilter: 0, levelSwing: 3,
  bigTrades: {}, showSignals: true, showAbsorption: false, signalKinds: SIGNAL_KINDS, notify: { sound: true, desktop: false }, signalTuning: "",
  panes: ["delta", "cvd"], statsTable: false, showBook: true, showProfile: true, showVwap: true, showNakedPocs: true, showLiquidations: true, showPulledWalls: true, showPriorSession: true,
  split: null, workspaces: [], workspace: null,
};

/** A stored second chart, or null when it is missing or malformed. */
function parseSplit(stored: unknown): SplitChart | null {
  const value = stored as Partial<SplitChart> | null;
  if (!value || typeof value !== "object") return null;
  const { exchange, symbol, interval, aggregation } = value;
  if (typeof exchange !== "string" || typeof symbol !== "string" || !/^[A-Z0-9]+$/.test(symbol) || typeof aggregation !== "string") return null;
  if (!INTERVALS.includes(interval as Settings["interval"])) return null;
  return { exchange, symbol, interval: interval as string, aggregation };
}

/** Settings from a stored document (account or browser), each field validated. */
function parseSettings(stored: Partial<Settings> | null): Settings {
  try {
    if (!stored || typeof stored !== "object") return DEFAULT_SETTINGS;
    return {
      exchange: typeof stored.exchange === "string" ? stored.exchange : DEFAULT_SETTINGS.exchange,
      symbol: typeof stored.symbol === "string" && /^[A-Z0-9]+$/.test(stored.symbol) ? stored.symbol : DEFAULT_SETTINGS.symbol,
      interval: INTERVALS.includes(stored.interval as Settings["interval"]) ? (stored.interval as Settings["interval"]) : DEFAULT_SETTINGS.interval,
      aggregation: typeof stored.aggregation === "string" ? stored.aggregation : DEFAULT_SETTINGS.aggregation,
      history: HISTORY.includes(stored.history as Settings["history"]) ? (stored.history as Settings["history"]) : DEFAULT_SETTINGS.history,
      view: stored.view === "hybrid" ? "hybrid" : "cluster",
      chartView: stored.chartView === "liquidity" ? "liquidity" : "footprint",
      brightness: typeof stored.brightness === "number" ? Math.min(100, Math.max(0, stored.brightness)) : DEFAULT_SETTINGS.brightness,
      liquidityStyle: typeof stored.liquidityStyle === "string" && stored.liquidityStyle in LIQUIDITY_STYLES ? stored.liquidityStyle : DEFAULT_SETTINGS.liquidityStyle,
      liquidityFilter: typeof stored.liquidityFilter === "number" ? Math.min(MAX_FILTER, Math.max(0, stored.liquidityFilter)) : DEFAULT_SETTINGS.liquidityFilter,
      levelSwing: LEVEL_SWINGS.includes(stored.levelSwing as LevelSwing) ? (stored.levelSwing as LevelSwing) : DEFAULT_SETTINGS.levelSwing,
      bigTrades: Object.fromEntries(
        // Older saves held one threshold for a market that is no longer recorded; it is dropped.
        Object.entries(typeof stored.bigTrades === "object" && stored.bigTrades ? stored.bigTrades : {}).filter(
          ([, value]) => BIG_TRADE_OPTIONS.includes(value as BigTrades),
        ),
      ) as Record<string, BigTrades>,
      showSignals: typeof stored.showSignals === "boolean" ? stored.showSignals : DEFAULT_SETTINGS.showSignals,
      showAbsorption: typeof stored.showAbsorption === "boolean" ? stored.showAbsorption : DEFAULT_SETTINGS.showAbsorption,
      signalKinds: Array.isArray(stored.signalKinds)
        ? SIGNAL_KINDS.filter((kind) => (stored.signalKinds as unknown[]).includes(kind))
        : DEFAULT_SETTINGS.signalKinds,
      notify: {
        sound: typeof stored.notify?.sound === "boolean" ? stored.notify.sound : true,
        desktop: typeof stored.notify?.desktop === "boolean" ? stored.notify.desktop : false,
      },
      signalTuning: isTuningText(stored.signalTuning) ? stored.signalTuning : DEFAULT_SETTINGS.signalTuning,
      panes: Array.isArray(stored.panes) ? PANE_KINDS.filter((kind) => (stored.panes as unknown[]).includes(kind)) : DEFAULT_SETTINGS.panes,
      statsTable: typeof stored.statsTable === "boolean" ? stored.statsTable : DEFAULT_SETTINGS.statsTable,
      showBook: typeof stored.showBook === "boolean" ? stored.showBook : DEFAULT_SETTINGS.showBook,
      showProfile: typeof stored.showProfile === "boolean" ? stored.showProfile : DEFAULT_SETTINGS.showProfile,
      showVwap: typeof stored.showVwap === "boolean" ? stored.showVwap : DEFAULT_SETTINGS.showVwap,
      showNakedPocs: typeof stored.showNakedPocs === "boolean" ? stored.showNakedPocs : DEFAULT_SETTINGS.showNakedPocs,
      showLiquidations: typeof stored.showLiquidations === "boolean" ? stored.showLiquidations : DEFAULT_SETTINGS.showLiquidations,
      showPulledWalls: typeof stored.showPulledWalls === "boolean" ? stored.showPulledWalls : DEFAULT_SETTINGS.showPulledWalls,
      showPriorSession: typeof stored.showPriorSession === "boolean" ? stored.showPriorSession : DEFAULT_SETTINGS.showPriorSession,
      split: parseSplit(stored.split),
      workspaces: parseWorkspaces(stored.workspaces, parseLayout),
      workspace: typeof stored.workspace === "string" ? stored.workspace : null,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

// The browser copy is a fallback (offline, first paint); the account copy wins when present.
function loadLocalSettings(): Settings {
  try {
    return parseSettings(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? "null") as Partial<Settings> | null);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

// Liquidity-map lower cut-off: at most this percent of full scale is hidden.
const MAX_FILTER = 60;
/** Brightness 0–100 → the percentile of visible heatmap cells shown at full intensity (99.9% … 95%):
 * only the largest resting orders reach the top of the scale, the rest of the book stays dark. */
const brightnessToPercentile = (brightness: number) => 0.999 - (brightness / 100) * 0.049;
// Heatmap time slices per candle (each must divide the interval evenly).
const HEATMAP_SLICES: Record<(typeof INTERVALS)[number], number> = { "1m": 6, "3m": 6, "5m": 10, "15m": 15, "30m": 15, "1h": 12 };

const numberOrZero = (value: string | null | undefined): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const priceText = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined) return "—";
  // At least one decimal, so a price moving from 75,782 to 75,782.1 keeps its width.
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 }).format(Number(value));
};

const signed = (value: number) => (value > 0 ? `+${formatQuantity(value)}` : formatQuantity(value));
const clockFormat = new Intl.DateTimeFormat([], { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

/** Two short tones; browsers allow audio once the page has had a user gesture. */
function beep() {
  try {
    const context = new AudioContext();
    [880, 1320].forEach((frequency, index) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.12, context.currentTime + index * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + index * 0.16 + 0.15);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(context.currentTime + index * 0.16);
      oscillator.stop(context.currentTime + index * 0.16 + 0.16);
    });
    window.setTimeout(() => void context.close(), 600);
  } catch {
    // No audio available: the pop-up still shows.
  }
}

type Replay = { clock: number; playing: boolean; speed: number };

const PANE_CHIP_LABELS: Record<PaneKind, string> = { delta: "Delta", volume: "Volume", cvd: "CVD", depth: `Depth ±${DEPTH_BAND * 100}%`, liq: "Liqs", oi: "OI", spot: "Spot CVD" };

/** A toggle button for a layer or pane, with its tooltip. */
/** `short`: the label on narrower screens (the layers row fits on one line at 1366 px); the full
 * label stays the button's name and the tooltip title. */
function Chip({ on, onToggle, help, count, short, children }: { on: boolean; onToggle: () => void; help: readonly [string, string]; count?: number; short?: string; children: string }) {
  return (
    <button type="button" className={`chip${on ? " on" : ""}`} aria-pressed={on} aria-label={short ? children : undefined} onClick={onToggle} {...tip(help)}>
      <i aria-hidden="true" />
      {short ? <><span className="chip-long">{children}</span><span className="chip-short">{short}</span></> : children}
      {count !== undefined && count > 0 && <em>{count}</em>}
    </button>
  );
}

export default function Home() {
  const [data, setData] = useState<FootprintResponse | null>(null);
  // Consecutive failed data requests. Failures are retried quietly; only a run of them shows
  // "Reconnecting" (never a raw error), and the last data received stays on screen.
  const [dataFailures, setDataFailures] = useState(0);
  // A short message for a user action that did not go through (e.g. creating an alert).
  const [notice, setNotice] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<"connecting" | "live" | "offline">("connecting");
  // Latency, trade rate and flow of the live stream; read by the header and the tape once a second.
  const [health] = useState(() => new FeedHealth());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  // ⌘ or Ctrl, read after mounting so the server-rendered page matches the first client render.
  const [mod, setMod] = useState("Ctrl ");
  useEffect(() => setMod(modifierKey()), []);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [exchange, setExchange] = useState(DEFAULT_EXCHANGE);
  const [symbol, setSymbol] = useState(DEFAULT_SYMBOL);
  const [interval, setIntervalValue] = useState<(typeof INTERVALS)[number]>("5m");
  // Row sizes come from the API (whole multiples of the instrument tick), so the UI cannot
  // offer a size the backend rejects. "1" is the backend's default and always supported.
  const [aggregation, setAggregation] = useState(DEFAULT_SETTINGS.aggregation);
  const [history, setHistory] = useState<(typeof HISTORY)[number]>("100");
  const [view, setView] = useState<FootprintView>("cluster");
  const [trade, setTrade] = useState<TapeTrade | null>(null);
  const [tape, setTape] = useState<TapeTrade[]>([]);
  const [book, setBook] = useState<BookSnapshot | null>(null);
  const [heatmap, setHeatmap] = useState<HeatmapResponse | null>(null);
  const [chartView, setChartView] = useState<ChartView>(DEFAULT_SETTINGS.chartView);
  const [panes, setPanes] = useState<PaneKind[]>(DEFAULT_SETTINGS.panes);
  const [statsTable, setStatsTable] = useState(DEFAULT_SETTINGS.statsTable);
  const [showBook, setShowBook] = useState(DEFAULT_SETTINGS.showBook);
  const [showProfile, setShowProfile] = useState(DEFAULT_SETTINGS.showProfile);
  const [showVwap, setShowVwap] = useState(DEFAULT_SETTINGS.showVwap);
  const [showNakedPocs, setShowNakedPocs] = useState(DEFAULT_SETTINGS.showNakedPocs);
  const [showLiquidations, setShowLiquidations] = useState(DEFAULT_SETTINGS.showLiquidations);
  const [liquidations, setLiquidations] = useState<Liquidations | null>(null);
  const [showPulledWalls, setShowPulledWalls] = useState(DEFAULT_SETTINGS.showPulledWalls);
  const [pulledWalls, setPulledWalls] = useState<PulledWalls | null>(null);
  const [showPriorSession, setShowPriorSession] = useState(DEFAULT_SETTINGS.showPriorSession);
  const [priorSession, setPriorSession] = useState<RangeProfile | null>(null);
  // The current session (UTC day), checked each minute; in a replay, the replay clock's day.
  const [liveDay, setLiveDay] = useState(() => sessionDayOf(Date.now()));
  const [derivatives, setDerivatives] = useState<Derivatives | null>(null);
  const [spotPerp, setSpotPerp] = useState<SpotPerp | null>(null);
  // The stream's mark, funding and open interest, for the header cell only (once a second).
  const [derivativesLive] = useState(() => new Channel<LiveDerivatives>());
  const [bookRows, setBookRows] = useState<BookRows | null>(null);
  const [brightness, setBrightness] = useState(DEFAULT_SETTINGS.brightness);
  const [liquidityStyle, setLiquidityStyle] = useState<LiquidityStyle>(DEFAULT_SETTINGS.liquidityStyle);
  const [liquidityFilter, setLiquidityFilter] = useState(DEFAULT_SETTINGS.liquidityFilter);
  const [levelSwing, setLevelSwing] = useState<LevelSwing>(DEFAULT_SETTINGS.levelSwing);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace<Layout>[]>([]);
  const [split, setSplit] = useState<SplitChart | null>(null);
  // Links between the charts: the main socket's trades, and the pointer of each chart.
  const [tradeBus] = useState(() => new Channel<TradeBatch>());
  const [crosshair] = useState(() => new Channel<CrosshairEvent>());
  const [activeWorkspace, setActiveWorkspace] = useState<string | null>(null);
  const [bigTradesBy, setBigTradesBy] = useState<Record<string, BigTrades>>(DEFAULT_SETTINGS.bigTrades);
  const [largeOrders, setLargeOrders] = useState<LargeOrder[]>([]);
  const [gaps, setGaps] = useState<FeedGap[]>([]);
  const [signals, setSignals] = useState<OrderFlowSignal[]>([]);
  const [signalTuning, setSignalTuning] = useState(DEFAULT_SETTINGS.signalTuning);
  // Read by the loaders, so a tuning change reloads only the signals (and a response under an
  // older tuning is dropped, not merged).
  const signalTuningRef = useRef(signalTuning);
  signalTuningRef.current = signalTuning;
  const signalsLoadRef = useRef<(() => void) | null>(null);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [tunables, setTunables] = useState<Tunable[]>([]);
  const [showSignals, setShowSignals] = useState(true);
  const [showAbsorption, setShowAbsorption] = useState(DEFAULT_SETTINGS.showAbsorption);
  const [signalKinds, setSignalKinds] = useState<SignalKind[]>(SIGNAL_KINDS);
  const [focus, setFocus] = useState<{ time: number; price: number; nonce: number } | null>(null);
  const [sideTab, setSideTab] = useState<"tape" | "signals" | "alerts">("tape");
  const [selectedSignal, setSelectedSignal] = useState<string | null>(null);
  // Live trades that arrive before the REST tape seed are held, then de-duplicated against it.
  const tapeSeeded = useRef(false);
  const pendingTape = useRef<TapeTrade[]>([]);
  // The forming candle built from the stream, the streamed trades it may still need (a newer
  // snapshot can have an older watermark than trades already seen), and the data effect's hooks
  // the stream calls into.
  const liveBarRef = useRef<LiveBar | null>(null);
  const liveTradesRef = useRef<LiveTrade[]>([]);
  // The market the buffered trades belong to: another market's trades must never be added.
  const liveTradesMarketRef = useRef("");
  const liveApplyRef = useRef<((trades: LiveTrade[]) => void) | null>(null);
  const liveSeedRef = useRef<(() => void) | null>(null);
  // Stored history changed (from the stream), and "read everything again" (after a reconnect).
  const liveChangedRef = useRef<((change: DataChanged) => void) | null>(null);
  const liveResyncRef = useRef<(() => void) | null>(null);
  const heatmapWanted = chartView === "liquidity" || panes.includes("depth");
  const heatmapWantedRef = useRef(heatmapWanted);
  heatmapWantedRef.current = heatmapWanted;
  const heatmapLoadRef = useRef<(() => void) | null>(null);
  // Spot vs perp CVD is read only while its pane is shown; loaded whole when the pane appears.
  const spotWanted = panes.includes("spot");
  const spotWantedRef = useRef(spotWanted);
  spotWantedRef.current = spotWanted;
  const spotLoadRef = useRef<(() => void) | null>(null);

  // Replay: the chart, tape and book show stored data up to `clock` only, as it was then.
  // The clock lives in a ref (advanced every frame); `replay` mirrors it for rendering, and
  // `replaySession` changes on a jump, which reloads everything at the new clock.
  const [mode, setMode] = useState<"live" | "replay">("live");
  const [replay, setReplay] = useState<Replay>({ clock: 0, playing: false, speed: 60 });
  const replayRef = useRef<Replay>(replay);
  const [replaySession, setReplaySession] = useState(0);
  const [replayTarget, setReplayTarget] = useState("");
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Read by the socket (which does not restart when the interval changes) to bucket liquidations.
  const intervalMsRef = useRef(INTERVAL_SECONDS[interval] * 1000);
  intervalMsRef.current = INTERVAL_SECONDS[interval] * 1000;

  const [alertRules, setAlertRules] = useState<AlertRule[]>([]);
  const [alertEvents, setAlertEvents] = useState<AlertEvent[]>([]);
  const [toasts, setToasts] = useState<AlertEvent[]>([]);
  const [notify, setNotify] = useState(DEFAULT_SETTINGS.notify);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const [alertDraft, setAlertDraft] = useState<(AlertDraft & { nonce: number }) | null>(null);
  const [priceMenu, setPriceMenu] = useState<{ x: number; y: number; price: number } | null>(null);

  const market = markets.find((item) => item.exchange === exchange && item.symbol === symbol) ?? null;
  // Big-trade thresholds are kept per market. BTC's from before several markets were recorded
  // is stored under the exchange alone.
  const marketKey = `${exchange}:${symbol}`;
  const asset = baseAsset(symbol);
  const marketLabels = useMemo(() => Object.fromEntries(markets.map((item) => [item.exchange, item.label])), [markets]);
  const bigTrades = bigTradesBy[marketKey] ?? (symbol === DEFAULT_SYMBOL ? bigTradesBy[exchange] : undefined) ?? defaultBigTrades(symbol);
  // Read by the chart's polling, which must not restart when only the threshold changes.
  const bigTradesRef = useRef(bigTrades);
  const rowSizes = market?.display_aggregations ?? [];
  const priceTick = market?.price_tick ?? null;

  // The user's chart drawings on this market; null until they have loaded, and drawing stays off
  // until then, so a failed load can never be followed by a save that wipes the stored ones.
  const [drawings, setDrawings] = useState<Drawing[] | null>(null);
  // The profile of each range-profile drawing, at the chart's row size.
  const rangeProfiles = useRangeProfiles(drawings, exchange, symbol, aggregation);
  const drawingSave = useRef<{ market: string; drawings: Drawing[]; timer: number } | null>(null);
  const saveDrawings = useCallback(() => {
    const pending = drawingSave.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    drawingSave.current = null;
    const [saveExchange, saveSymbol] = pending.market.split(":");
    // keepalive: a save that is still waiting when the page closes is sent anyway.
    apiJson(`/api/v1/me/drawings/${saveExchange}/${saveSymbol}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ drawings: pending.drawings }), keepalive: true })
      .catch((error: unknown) => {
        const message = failureMessage(error, "drawings");
        const retry = !(error instanceof ApiError) || error.status === null || error.status >= 500;
        setNotice(retry ? `Drawings not saved yet, retrying. ${message}` : `Drawings not saved. ${message}`);
        // A server or network failure is tried again in a few seconds, unless a newer change has queued its own save.
        if (retry && !drawingSave.current) drawingSave.current = { ...pending, timer: window.setTimeout(saveDrawings, 5_000) };
      });
  }, []);
  useEffect(() => {
    setDrawings(null);
    let active = true;
    let timer = 0;
    const load = (attempt: number) => {
      apiJson<{ drawings?: unknown }>(`/api/v1/me/drawings/${exchange}/${symbol}`, { cache: "no-store" })
        .then((body) => active && setDrawings(parseDrawings(body.drawings)))
        .catch(() => {
          if (active) timer = window.setTimeout(() => load(attempt + 1), Math.min(15_000, 2_000 * 2 ** attempt));
        });
    };
    load(0);
    return () => {
      active = false;
      window.clearTimeout(timer);
      saveDrawings();
    };
  }, [exchange, symbol, saveDrawings]);
  const changeDrawings = useCallback((next: Drawing[]) => {
    setDrawings(next);
    if (drawingSave.current) window.clearTimeout(drawingSave.current.timer);
    drawingSave.current = { market: marketKey, drawings: next, timer: window.setTimeout(saveDrawings, 600) };
  }, [marketKey, saveDrawings]);
  useEffect(() => {
    window.addEventListener("pagehide", saveDrawings);
    return () => window.removeEventListener("pagehide", saveDrawings);
  }, [saveDrawings]);

  const jumpReplay = useCallback((clock: number, playing = false) => {
    replayRef.current = { ...replayRef.current, clock, playing };
    setReplay(replayRef.current);
    setMode("replay");
    setReplaySession((value) => value + 1);
  }, []);

  // Restore the viewer's last layout once on mount, then keep it saved. A link such as
  // /?exchange=…&interval=…&replay=<ISO time> (from the research page) opens a paused replay.
  const layout: Layout = useMemo(
    () => ({ exchange, symbol, interval, aggregation, history, view, chartView, brightness, liquidityStyle, liquidityFilter, levelSwing, showSignals, showAbsorption, signalKinds, panes, statsTable, showBook, showProfile, showVwap, showNakedPocs, showLiquidations, showPulledWalls, showPriorSession, split }),
    [exchange, symbol, interval, aggregation, history, view, chartView, brightness, liquidityStyle, liquidityFilter, levelSwing, showSignals, showAbsorption, signalKinds, panes, statsTable, showBook, showProfile, showVwap, showNakedPocs, showLiquidations, showPulledWalls, showPriorSession, split],
  );

  const applySettings = useCallback((saved: Settings) => {
    setExchange(saved.exchange);
    setSymbol(saved.symbol);
    setIntervalValue(saved.interval);
    setAggregation(saved.aggregation);
    setHistory(saved.history);
    setView(saved.view);
    setChartView(saved.chartView);
    setBrightness(saved.brightness);
    setLiquidityStyle(saved.liquidityStyle);
    setLiquidityFilter(saved.liquidityFilter);
    setLevelSwing(saved.levelSwing);
    setBigTradesBy(saved.bigTrades);
    setShowSignals(saved.showSignals);
    setShowAbsorption(saved.showAbsorption);
    setSignalKinds(saved.signalKinds);
    setNotify(saved.notify);
    setSignalTuning(saved.signalTuning);
    setPanes(saved.panes);
    setStatsTable(saved.statsTable);
    setShowBook(saved.showBook);
    setShowProfile(saved.showProfile);
    setShowVwap(saved.showVwap);
    setShowNakedPocs(saved.showNakedPocs);
    setShowLiquidations(saved.showLiquidations);
    setShowPulledWalls(saved.showPulledWalls);
    setShowPriorSession(saved.showPriorSession);
    setSplit(saved.split);
    setWorkspaces(saved.workspaces);
    setActiveWorkspace(saved.workspace);
  }, []);

  useEffect(() => {
    const saved = loadLocalSettings();
    const query = new URLSearchParams(window.location.search);
    setExchange(query.get("exchange") ?? saved.exchange);
    setSymbol(query.get("symbol")?.toUpperCase() ?? saved.symbol);
    const linkedInterval = query.get("interval") as Settings["interval"] | null;
    setIntervalValue(linkedInterval && INTERVALS.includes(linkedInterval) ? linkedInterval : saved.interval);
    setAggregation(query.get("aggregation") ?? saved.aggregation);
    setHistory(saved.history);
    setView(saved.view);
    setChartView(saved.chartView);
    setBrightness(saved.brightness);
    setLiquidityStyle(saved.liquidityStyle);
    setLiquidityFilter(saved.liquidityFilter);
    setLevelSwing(saved.levelSwing);
    setBigTradesBy(saved.bigTrades);
    setShowSignals(saved.showSignals);
    setShowAbsorption(saved.showAbsorption);
    setSignalKinds(saved.signalKinds);
    setNotify(saved.notify);
    setSignalTuning(saved.signalTuning);
    setPanes(saved.panes);
    setStatsTable(saved.statsTable);
    setShowBook(saved.showBook);
    setShowProfile(saved.showProfile);
    setShowVwap(saved.showVwap);
    setShowNakedPocs(saved.showNakedPocs);
    setShowLiquidations(saved.showLiquidations);
    setShowPulledWalls(saved.showPulledWalls);
    setShowPriorSession(saved.showPriorSession);
    setSplit(saved.split);
    setWorkspaces(saved.workspaces);
    setActiveWorkspace(saved.workspace);
    const linked = Boolean(query.get("interval") || query.get("replay"));
    // The account's settings follow the user across devices (a research link keeps its own view).
    void apiFetch("/api/v1/me/settings", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { settings?: Partial<Settings> } | null) => {
        if (!body?.settings || !Object.keys(body.settings).length) return;
        const account = parseSettings(body.settings);
        if (!linked) applySettings(account);
        // A linked view keeps its own layout, but the saved layouts are the account's: the save
        // that follows must not replace ones made on another device with this browser's copy.
        else setWorkspaces(account.workspaces);
      })
      .catch(() => undefined)
      .finally(() => setSettingsLoaded(true));
    const replayAt = Date.parse(query.get("replay") ?? "");
    if (Number.isFinite(replayAt)) {
      jumpReplay(replayAt);
      const price = Number(query.get("price"));
      if (Number.isFinite(price) && price > 0) setFocus({ time: replayAt, price, nonce: Date.now() });
    }
    // The link has done its job; a reload should not re-enter the replay.
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
  }, [jumpReplay, applySettings]);

  useEffect(() => {
    if (!settingsLoaded) return undefined;
    const settings: Settings = { ...layout, bigTrades: bigTradesBy, notify, signalTuning, workspaces, workspace: activeWorkspace };
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // Storage unavailable: the account copy still keeps them.
    }
    // Saved to the account shortly after the last change.
    const timer = window.setTimeout(() => {
      void apiFetch("/api/v1/me/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(settings) }).catch(() => undefined);
    }, 1_000);
    return () => window.clearTimeout(timer);
  }, [settingsLoaded, layout, bigTradesBy, notify, signalTuning, workspaces, activeWorkspace]);

  // Nothing loads without the market list, so it is retried (2 s, 4 s, … up to 15 s apart)
  // until it arrives.
  useEffect(() => {
    let active = true;
    let timer = 0;
    const loadMarkets = async (attempt: number) => {
      try {
        const body = await apiJson<{ markets?: unknown }>(`/api/v1/markets`, { cache: "no-store" });
        if (!isMarketList(body.markets)) throw new Error("unexpected markets response");
        if (active) setMarkets(body.markets);
      } catch (error) {
        if (!active) return;
        failureMessage(error, "markets");
        setDataFailures((count) => count + 1);
        timer = window.setTimeout(() => void loadMarkets(attempt + 1), Math.min(15_000, 2_000 * 2 ** attempt));
      }
    };
    void loadMarkets(0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  // An unknown exchange (e.g. an old saved setting) falls back to the first market; a row size
  // the market does not offer falls back to its default.
  useEffect(() => {
    if (!markets.length) return;
    const selected = markets.find((item) => item.exchange === exchange && item.symbol === symbol);
    if (!selected) {
      setExchange(markets[0].exchange);
      setSymbol(markets[0].symbol);
      return;
    }
    setAggregation((current) => (selected.display_aggregations.includes(current) ? current : selected.display_aggregation_default));
  }, [markets, exchange, symbol]);

  const marketReady = settingsLoaded && market !== null && market.display_aggregations.includes(aggregation);

  useEffect(() => {
    if (!marketReady) return undefined;
    let active = true;
    let fullInFlight = false;
    let liveInFlight = false;
    let timer = 0;
    const limit = Number(history);
    const seconds = INTERVAL_SECONDS[interval];
    const slices = HEATMAP_SLICES[interval];
    const replaying = mode === "replay";
    setData(null);
    setHeatmap(null);
    setLargeOrders([]);
    setGaps([]);
    setSignals([]);
    setLiquidations(null);
    setPulledWalls(null);
    setDerivatives(null);
    setSpotPerp(null);
    if (replaying) {
      setTape([]);
      setTrade(null);
      setBook(null);
    }

    type Range = { start: string; end: string } | null;
    const withRange = (parameters: URLSearchParams, range: Range) => {
      if (range) {
        parameters.set("start", range.start);
        parameters.set("end", range.end);
      }
      return parameters;
    };
    const getJson = (path: string, parameters: URLSearchParams): Promise<unknown> => apiJson(`${path}?${parameters.toString()}`, { cache: "no-store" });
    const base = (candles: number) => new URLSearchParams({ exchange, symbol, interval, candles: String(candles) });

    const fetchFootprint = async (candles: number, sessions: boolean, range: Range): Promise<FootprintResponse> => {
      const parameters = base(candles);
      for (const [key, value] of Object.entries({ aggregation, session_timezone: "UTC", session_start_hour: "0", sessions: String(sessions) })) parameters.set(key, value);
      const result = await getJson("/api/v1/footprint", withRange(parameters, range));
      if (!isFootprintResponse(result)) throw new Error("unexpected footprint response");
      return result;
    };

    const fetchHeatmap = async (candles: number, range: Range): Promise<HeatmapResponse> => {
      const parameters = base(candles);
      parameters.set("aggregation", aggregation);
      parameters.set("slices", String(slices));
      const result = await getJson("/api/v1/heatmap", withRange(parameters, range));
      if (!isHeatmapResponse(result)) throw new Error("unexpected heatmap response");
      return result;
    };
    const settle = <T,>(promise: Promise<T>) =>
      promise.then((value) => ({ status: "fulfilled", value }) as const, (reason: unknown) => ({ status: "rejected", reason }) as const);

    // Overlays are optional: a failure keeps the footprint and leaves the overlay empty.
    // `replace` swaps the whole window's overlays; otherwise the fetched bars are merged in.
    const fetchOverlays = async (candles: number, replace: boolean, range: Range, includeGaps = replace) => {
      const requests: Promise<void>[] = [];
      // Liquidations, open interest and funding for the same candles (optional, like the others).
      const windowStart = replaying ? replayRange(replayRef.current.clock, seconds, limit).start : new Date(Date.now() - limit * seconds * 1000).toISOString();
      if (spotWantedRef.current) {
        requests.push(
          getJson("/api/v1/cvd/spot-perp", withRange(base(candles), range)).then((body) => {
            const incoming = parseSpotPerp(body);
            if (active && incoming) setSpotPerp((current) => (replace ? incoming : mergeSpotPerp(current, incoming, Date.parse(windowStart))));
          }),
        );
      }
      requests.push(
        getJson("/api/v1/liquidations", withRange(base(candles), range)).then((body) => {
          const incoming = parseLiquidations(body);
          if (active && incoming) setLiquidations((current) => (replace ? incoming : mergeLiquidations(current, incoming, Date.parse(windowStart))));
        }),
        getJson("/api/v1/pulled-walls", withRange(base(candles), range)).then((body) => {
          const incoming = parsePulledWalls(body);
          if (active && incoming) setPulledWalls((current) => (replace ? incoming : mergePulledWalls(current, incoming, Date.parse(windowStart))));
        }),
        getJson("/api/v1/derivatives", withRange(base(candles), range)).then((body) => {
          const incoming = parseDerivatives(body);
          if (!active || !incoming) return;
          setDerivatives((current) => {
            if (replace || !current) return incoming;
            const merged = new Map(current.bars.map((bar) => [bar.time, bar]));
            for (const bar of incoming.bars) merged.set(bar.time, bar);
            return { before: current.before, bars: [...merged.values()].filter((bar) => bar.time >= Date.parse(windowStart)).sort((left, right) => left.time - right.time) };
          });
        }),
      );
      const threshold = bigTradesRef.current;
      if (threshold !== "off") {
        const parameters = withRange(base(candles), range);
        parameters.set("min_quantity", threshold);
        requests.push(
          getJson("/api/v1/trades/large", parameters).then((body) => {
            const orders = (body as { orders?: LargeOrder[] }).orders;
            if (active && Array.isArray(orders)) setLargeOrders((current) => (replace ? orders : mergeLargeOrders(current, orders)));
          }),
        );
      }
      {
        const parameters = withRange(base(candles), range);
        parameters.set("aggregation", aggregation);
        const tuning = signalTuningRef.current;
        if (tuning) parameters.set("tuning", tuning);
        requests.push(
          getJson("/api/v1/signals", parameters).then((body) => {
            const { signals: incoming, range: window } = body as { signals?: unknown; range?: { start?: string } };
            if (!active || !isSignalList(incoming) || tuning !== signalTuningRef.current) return;
            const windowStart = window?.start ?? "";
            setSignals((current) => (replace || !windowStart ? [...incoming].reverse() : mergeSignals(current, incoming, windowStart)));
          }),
        );
      }
      if (includeGaps) {
        const gapRange = replaying ? replayRange(replayRef.current.clock, seconds, limit) : range;
        requests.push(
          getJson("/api/v1/feed/gaps", withRange(base(limit), gapRange)).then((body) => {
            const found = (body as { gaps?: FeedGap[] }).gaps;
            if (active && Array.isArray(found)) setGaps(found);
          }),
        );
      }
      await Promise.allSettled(requests);
    };

    // In a replay the tape and book come from storage at the clock, not from the stream.
    const loadReplayTape = async (clock: number) => {
      const at = new Date(Math.floor(clock / 1000) * 1000).toISOString();
      const [trades, snapshot] = await Promise.allSettled([
        getJson("/api/v1/trades/recent", new URLSearchParams({ exchange, symbol, limit: String(TAPE_LIMIT), end: at })),
        getJson("/api/v1/orderbook/latest", new URLSearchParams({ exchange, symbol, at, rows: aggregation, row_count: String(BOOK_ROW_COUNT) })),
      ]);
      if (!active) return;
      if (trades.status === "fulfilled") {
        const list = ((trades.value as { trades?: unknown[] }).trades ?? []).filter(isTapeTrade);
        setTape(list);
        setTrade(list[0] ?? null);
      }
      setBook(snapshot.status === "fulfilled" && isBookSnapshot((snapshot.value as { book?: unknown }).book) ? ((snapshot.value as { book: BookSnapshot }).book) : null);
      const rows = snapshot.status === "fulfilled" ? (snapshot.value as { rows?: unknown }).rows : null;
      setBookRows(isBookRows(rows) ? rows : null);
    };

    // The heatmap is optional: a failed refresh keeps the last one and is retried on the next poll.
    const applyHeatmap = (outcome: PromiseSettledResult<HeatmapResponse>, merge: boolean) => {
      if (!active) return;
      if (outcome.status === "rejected") {
        failureMessage(outcome.reason, "heatmap");
        return;
      }
      setHeatmap((current) => (merge && current ? mergeHeatmap(current, outcome.value) : outcome.value));
    };

    const handleError = (error: unknown) => {
      if (!active) return;
      failureMessage(error, "footprint");
      setDataFailures((count) => count + 1);
    };

    const loadFull = async () => {
      if (fullInFlight) return;
      fullInFlight = true;
      try {
        const range = replaying ? replayRange(replayRef.current.clock, seconds, limit) : null;
        // The footprint is shown as soon as it arrives; the heatmap and overlays fill in after.
        const heat = heatmapWantedRef.current ? settle(fetchHeatmap(limit, range)) : null;
        if (replaying) void loadReplayTape(replayRef.current.clock);
        const result = await fetchFootprint(limit, true, range);
        if (!active) return;
        setData(result);
        // The stream-built forming candle is at least as current as the one just read.
        publishLive();
        if (heat) void heat.then((outcome) => applyHeatmap(outcome, false));
        void fetchOverlays(limit, true, range);
        setDataFailures(0);
        setUpdatedAt(new Date());
      } catch (error) {
        handleError(error);
      } finally {
        fullInFlight = false;
      }
    };

    // Re-read the newest `candles` bars (ending at `range`, or now) and merge them in.
    const loadRecent = async (candles: number, range: Range, sessions: boolean) => {
      const [result, heat] = await Promise.all([
        fetchFootprint(candles, sessions, range),
        heatmapWantedRef.current ? settle(fetchHeatmap(candles, range)) : Promise.resolve(null),
      ]);
      if (!active) return;
      if (heat) applyHeatmap(heat, true);
      setData((current) =>
        current ? { ...current, bars: mergeBars(current.bars, result.bars, limit), session_profiles: sessions ? result.session_profiles : current.session_profiles } : current,
      );
      setDataFailures(0);
      setUpdatedAt(new Date());
    };

    // Put the stream-built forming candle into the chart (only that candle changes).
    const publishLive = () => {
      const bar = liveBarRef.current;
      if (replaying || !bar || !active) return;
      const forming = liveBarToFootprint(bar);
      setData((current) => (current ? { ...current, bars: mergeBars(current.bars, [forming], limit) } : current));
    };

    const loadLive = async () => {
      if (liveInFlight || fullInFlight) return;
      liveInFlight = true;
      try {
        await loadRecent(LIVE_CANDLES, null, false);
        void fetchOverlays(LIVE_CANDLES, false, null);
      } catch (error) {
        handleError(error);
      } finally {
        liveInFlight = false;
      }
    };

    // Shown only on request (liquidity view or book-depth pane): load it whole when it appears.
    heatmapLoadRef.current = () => {
      const range = replaying ? replayRange(replayRef.current.clock, seconds, limit) : null;
      void settle(fetchHeatmap(limit, range)).then((outcome) => applyHeatmap(outcome, false));
    };
    // After a tuning change: the window's signals again, under the new thresholds.
    signalsLoadRef.current = () => {
      const range = replaying ? replayRange(replayRef.current.clock, seconds, limit) : null;
      const parameters = withRange(base(limit), range);
      parameters.set("aggregation", aggregation);
      const tuning = signalTuningRef.current;
      if (tuning) parameters.set("tuning", tuning);
      void getJson("/api/v1/signals", parameters)
        .then((body) => {
          const incoming = (body as { signals?: unknown }).signals;
          if (active && isSignalList(incoming) && tuning === signalTuningRef.current) setSignals([...incoming].reverse());
        })
        .catch((error: unknown) => failureMessage(error, "signals"));
    };
    spotLoadRef.current = () => {
      const range = replaying ? replayRange(replayRef.current.clock, seconds, limit) : null;
      void getJson("/api/v1/cvd/spot-perp", withRange(base(limit), range))
        .then((body) => {
          const incoming = parseSpotPerp(body);
          if (active && incoming) setSpotPerp(incoming);
        })
        .catch((error: unknown) => failureMessage(error, "spot vs perp CVD"));
    };

    if (!replaying) {
      const stepUnits = decimalUnits(aggregation);
      if (liveTradesMarketRef.current !== `${exchange}:${symbol}`) {
        liveTradesRef.current = [];
        liveTradesMarketRef.current = `${exchange}:${symbol}`;
      }
      const timers: number[] = [];
      const closeTimers = new Map<number, number>();
      // A backend without /footprint/live: poll the newest candles every 2 s instead.
      let legacy = false;
      let seedInFlight = false;
      const utcSession = (start: number) => isoSeconds(Math.floor(start / 86_400_000) * 86_400_000);

      // Read a candle back once it has closed: the stored numbers replace the streamed ones, and
      // the signals and big trades of that candle appear.
      const onBarClose = async () => {
        if (!active || legacy || document.hidden) return;
        try {
          await loadRecent(LIVE_CANDLES, null, false);
          publishLive();
          await fetchOverlays(LIVE_CANDLES, false, null);
        } catch (error) {
          handleError(error);
        }
      };
      const scheduleClose = (bar: LiveBar) => {
        if (closeTimers.has(bar.end)) return;
        const timer = window.setTimeout(() => {
          closeTimers.delete(bar.end);
          void onBarClose();
        }, Math.max(0, bar.end - Date.now()) + BAR_CLOSE_DELAY_MS);
        closeTimers.set(bar.end, timer);
      };

      const loadSeed = async () => {
        if (!active || legacy || seedInFlight || document.hidden) return;
        seedInFlight = true;
        try {
          const body = await getJson(
            "/api/v1/footprint/live",
            new URLSearchParams({ exchange, symbol, interval, aggregation, session_timezone: "UTC", session_start_hour: "0" }),
          );
          if (!active) return;
          if (!isLiveSnapshot(body)) throw new Error("unexpected live footprint response");
          const bar = liveBarFromSnapshot(body, stepUnits);
          // Trades streamed past the snapshot's watermark go on top of it.
          liveTradesRef.current = liveTradesRef.current.filter((item) => item.id > bar.lastTradeId && item.time >= bar.start);
          for (const item of liveTradesRef.current) addTrade(bar, item);
          // Self-check: when both hold exactly the same trades, the streamed candle must equal
          // the stored one. A difference is logged (storage wins either way).
          const previous = liveBarRef.current;
          if (previous && previous.time === bar.time && previous.lastTradeId === bar.lastTradeId) {
            performance.mark("undercandle:live-check");
            const streamed = liveBarToFootprint(previous);
            const stored = liveBarToFootprint(bar);
            if (!sameCandle(streamed, stored)) console.warn("[live] streamed candle differed from storage", { streamed, stored });
          }
          liveBarRef.current = bar;
          scheduleClose(bar);
          publishLive();
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            legacy = true;
            timers.push(window.setInterval(() => void loadLive(), LEGACY_LIVE_REFRESH_MS));
          } else {
            failureMessage(error, "live candle");
          }
        } finally {
          seedInFlight = false;
        }
      };

      liveApplyRef.current = (trades) => {
        if (legacy) return;
        let bar = liveBarRef.current;
        let changed = false;
        for (const item of trades) {
          liveTradesRef.current.push(item);
          if (!bar) continue;
          if (item.time >= bar.end) {
            // A candle closed: continue in the next one until its snapshot arrives. A jump of
            // more than a few candles means the stream was away: start again from a snapshot.
            if (item.time >= bar.end + 3 * seconds * 1000) {
              void loadSeed();
              continue;
            }
            while (item.time >= bar.end) {
              bar = nextLiveBar(bar, bar.end, utcSession(bar.end));
              scheduleClose(bar);
            }
            liveBarRef.current = bar;
            liveTradesRef.current = liveTradesRef.current.filter((kept) => kept.time >= bar!.start);
            changed = true;
          }
          if (addTrade(bar, item)) changed = true;
        }
        if (liveTradesRef.current.length > MAX_BUFFERED_TRADES) liveTradesRef.current = liveTradesRef.current.slice(-MAX_BUFFERED_TRADES);
        if (changed) publishLive();
      };
      liveSeedRef.current = () => void loadSeed();

      const refreshHeatmap = async () => {
        if (!heatmapWantedRef.current || document.hidden) return;
        applyHeatmap(await settle(fetchHeatmap(LIVE_CANDLES, null)), true);
      };
      const reload = async () => {
        if (document.hidden) return;
        await loadFull();
        await loadSeed();
      };
      // The newest bars (late trades, the last close) and the session profile, merged in.
      const refreshRecent = async () => {
        if (document.hidden || fullInFlight) return;
        try {
          await loadRecent(RECENT_REFRESH_CANDLES, null, true);
          publishLive();
        } catch (error) {
          handleError(error);
        }
      };
      // Stored history changed: reload the window if it shows that span (several announcements
      // in a row, as a backfill completes range by range, cause one reload).
      let changedTimer = 0;
      liveChangedRef.current = (change) => {
        if (!changeTouchesWindow(change, Date.now() - limit * seconds * 1000)) return;
        window.clearTimeout(changedTimer);
        changedTimer = window.setTimeout(() => void reload(), CHANGED_RELOAD_DELAY_MS);
      };
      liveResyncRef.current = () => void reload();
      // A hidden tab stops reading; coming back reads everything again.
      const onVisibility = () => {
        if (!document.hidden) void reload();
      };
      document.addEventListener("visibilitychange", onVisibility);

      void reload();
      timers.push(
        window.setInterval(() => void refreshRecent(), RECENT_REFRESH_MS),
        window.setInterval(() => void reload(), FULL_RESYNC_MS),
        window.setInterval(() => void loadSeed(), LIVE_SEED_MS),
        window.setInterval(() => !document.hidden && !legacy && void fetchOverlays(LIVE_CANDLES, false, null), OVERLAY_REFRESH_MS),
        window.setInterval(() => void refreshHeatmap(), HEATMAP_REFRESH_MS),
      );
      return () => {
        active = false;
        timers.forEach((timer) => window.clearInterval(timer));
        closeTimers.forEach((timer) => window.clearTimeout(timer));
        window.clearTimeout(changedTimer);
        document.removeEventListener("visibilitychange", onVisibility);
        liveApplyRef.current = null;
        liveSeedRef.current = null;
        liveChangedRef.current = null;
        liveResyncRef.current = null;
        liveBarRef.current = null;
        heatmapLoadRef.current = null;
        spotLoadRef.current = null;
        signalsLoadRef.current = null;
      };
    }

    void loadFull();

    // Replay frames: advance the clock by real elapsed time × speed (never into the future),
    // then re-read every bar the clock touched since the last frame, up to the clock.
    let previous = replayRef.current.clock;
    let lastReal = performance.now();
    let frames = 0;
    const frame = async () => {
      if (!active) return;
      const now = performance.now();
      const elapsed = now - lastReal;
      lastReal = now;
      const state = replayRef.current;
      if (state.playing && !fullInFlight) {
        const limitMs = Date.now() - 2_000;
        const clock = advanceClock(state.clock, elapsed, state.speed, limitMs);
        replayRef.current = { ...state, clock, playing: clock < limitMs };
        setReplay(replayRef.current);
        const candles = barsSince(previous, clock, seconds);
        previous = clock;
        frames += 1;
        try {
          if (candles >= limit) {
            await loadFull();
          } else {
            const range = replayRange(clock, seconds, candles);
            await Promise.all([
              loadRecent(candles, range, frames % REPLAY_GAP_EVERY === 0),
              fetchOverlays(candles, false, range, frames % REPLAY_GAP_EVERY === 0),
              loadReplayTape(clock),
            ]);
          }
        } catch (error) {
          handleError(error);
        }
      } else {
        previous = state.clock;
      }
      if (active) timer = window.setTimeout(() => void frame(), Math.max(0, REPLAY_TICK_MS - (performance.now() - now)));
    };
    timer = window.setTimeout(() => void frame(), REPLAY_TICK_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
      heatmapLoadRef.current = null;
      spotLoadRef.current = null;
      signalsLoadRef.current = null;
    };
  }, [aggregation, history, interval, exchange, symbol, marketReady, mode, replaySession]);

  // A tuning change reloads the signals only (not the chart).
  const loadedTuning = useRef(signalTuning);
  useEffect(() => {
    if (loadedTuning.current === signalTuning) return;
    loadedTuning.current = signalTuning;
    signalsLoadRef.current?.();
  }, [signalTuning]);
  // The labels of the tunable settings, for "tuned" descriptions.
  useEffect(() => {
    if (signalTuning || tuningOpen) loadTunables().then(setTunables).catch(() => undefined);
  }, [signalTuning, tuningOpen]);

  // The heatmap is not fetched while nothing draws it: load it when a view that does is chosen.
  const heatmapWasWanted = useRef(heatmapWanted);
  useEffect(() => {
    if (heatmapWanted && !heatmapWasWanted.current) heatmapLoadRef.current?.();
    heatmapWasWanted.current = heatmapWanted;
  }, [heatmapWanted]);
  const spotWasWanted = useRef(spotWanted);
  useEffect(() => {
    if (spotWanted && !spotWasWanted.current) spotLoadRef.current?.();
    spotWasWanted.current = spotWanted;
  }, [spotWanted]);

  // Changing the big-trade threshold reloads only the big trades, not the whole chart.
  const bigTradesLoaded = useRef(false);
  useEffect(() => {
    bigTradesRef.current = bigTrades;
    // The first run is covered by the chart's own load.
    if (!bigTradesLoaded.current) {
      bigTradesLoaded.current = true;
      return undefined;
    }
    if (bigTrades === "off") {
      setLargeOrders([]);
      return undefined;
    }
    let active = true;
    const limit = Number(history);
    const parameters = new URLSearchParams({ exchange, symbol, interval, candles: String(limit), min_quantity: bigTrades });
    if (mode === "replay") {
      const range = replayRange(replayRef.current.clock, INTERVAL_SECONDS[interval], limit);
      parameters.set("start", range.start);
      parameters.set("end", range.end);
    }
    apiJson<{ orders?: LargeOrder[] }>(`/api/v1/trades/large?${parameters.toString()}`, { cache: "no-store" })
      .then((body) => {
        if (active && Array.isArray(body.orders)) setLargeOrders(body.orders);
      })
      .catch((error) => failureMessage(error, "big trades"));
    return () => {
      active = false;
    };
    // Only the threshold triggers this; a market, interval or history change reloads the chart,
    // big trades included.
  }, [bigTrades]);

  // Live tape and book seed (the stream keeps them current afterwards).
  useEffect(() => {
    if (mode !== "live") return undefined;
    let active = true;
    tapeSeeded.current = false;
    pendingTape.current = [];
    setTape([]);
    setTrade(null);
    setBook(null);
    setBookRows(null);
    const seed = async () => {
      try {
        const [tradesResponse, bookResponse] = await Promise.all([
          apiFetch(`/api/v1/trades/recent?exchange=${exchange}&symbol=${symbol}&limit=${TAPE_LIMIT}`, { cache: "no-store" }),
          apiFetch(`/api/v1/orderbook/latest?exchange=${exchange}&symbol=${symbol}&rows=${aggregation}&row_count=${BOOK_ROW_COUNT}`, { cache: "no-store" }),
        ]);
        if (tradesResponse.ok) {
          const body = (await tradesResponse.json()) as { trades?: unknown[] };
          const trades = (body.trades ?? []).filter(isTapeTrade);
          if (active) {
            setTape(mergeTape(trades, pendingTape.current, TAPE_LIMIT));
            pendingTape.current = [];
            tapeSeeded.current = true;
          }
        }
        if (bookResponse.ok) {
          const body = (await bookResponse.json()) as { book?: unknown; rows?: unknown };
          if (active && isBookSnapshot(body.book)) setBook((current) => current ?? (body.book as BookSnapshot));
          if (active && isBookRows(body.rows)) setBookRows((current) => current ?? (body.rows as BookRows));
        }
      } catch {
        // The live stream still fills the tape and ladder.
        tapeSeeded.current = true;
      }
    };
    void seed();
    return () => {
      active = false;
    };
  }, [exchange, symbol, mode, aggregation]);

  const refreshAlerts = useCallback(async () => {
    try {
      const [rulesResponse, eventsResponse] = await Promise.all([
        apiFetch(`/api/v1/alerts/rules`, { cache: "no-store" }),
        apiFetch(`/api/v1/alerts/events?limit=50`, { cache: "no-store" }),
      ]);
      if (rulesResponse.ok) setAlertRules(((await rulesResponse.json()) as { rules: AlertRule[] }).rules);
      if (eventsResponse.ok) setAlertEvents(((await eventsResponse.json()) as { events: AlertEvent[] }).events);
    } catch {
      // Alerts are optional; the chart keeps working.
    }
  }, []);
  useEffect(() => {
    void refreshAlerts();
  }, [refreshAlerts]);

  const onAlert = useCallback(
    (event: AlertEvent) => {
      setAlertEvents((current) => [event, ...current.filter((item) => item.id !== event.id)].slice(0, 50));
      setToasts((current) => [event, ...current].slice(0, 4));
      window.setTimeout(() => setToasts((current) => current.filter((item) => item.id !== event.id)), TOAST_MS);
      if (notifyRef.current.sound) beep();
      if (notifyRef.current.desktop && typeof Notification !== "undefined" && Notification.permission === "granted") {
        new Notification(event.rule_name || "Order flow alert", { body: event.message, tag: event.id });
      }
      // A "once" rule has just switched itself off.
      void refreshAlerts();
    },
    [refreshAlerts],
  );

  useEffect(() => {
    let socket: WebSocket | null = null;
    let retry = 0;
    let stopped = false;
    let wasOffline = false;
    let flushTimer = 0;
    // Messages are collected and applied together: one render per batch, not one per trade.
    const arrived: TapeTrade[] = [];
    const arrivedLiquidations: LiquidationOrder[] = [];
    const arrivedPulls: PulledWall[] = [];
    let latestBook: BookSnapshot | null = null;
    let latestRows: BookRows | null = null;
    health.reset();

    const flush = () => {
      window.clearTimeout(flushTimer);
      flushTimer = 0;
      // A replay shows stored data at its clock; live prints would mix in the present.
      if (modeRef.current !== "live") {
        arrived.length = 0;
        arrivedLiquidations.length = 0;
        arrivedPulls.length = 0;
        latestBook = latestRows = null;
        return;
      }
      if (latestBook) setBook(latestBook);
      if (latestRows) setBookRows(latestRows);
      latestBook = latestRows = null;
      if (arrivedLiquidations.length) {
        const orders = arrivedLiquidations.splice(0);
        const intervalMs = intervalMsRef.current;
        setLiquidations((current) => orders.reduce((state, order) => addLiquidation(state, order, intervalMs), current));
      }
      if (arrivedPulls.length) {
        const walls = arrivedPulls.splice(0);
        setPulledWalls((current) => addPulledWalls(current, walls));
      }
      if (!arrived.length) return;
      const batch = arrived.splice(0);
      health.record(batch);
      const newestFirst = [...batch].reverse();
      setTrade(newestFirst[0]);
      if (tapeSeeded.current) setTape((current) => [...newestFirst, ...current].slice(0, TAPE_LIMIT));
      else pendingTape.current.push(...batch);
      const live: LiveTrade[] = [];
      for (const item of batch) {
        try {
          const parsed = liveTrade(item);
          if (parsed) live.push(parsed);
        } catch {
          // A malformed number is skipped; the next snapshot of the candle includes the trade.
        }
      }
      if (live.length) {
        live.sort((left, right) => left.id - right.id);
        liveApplyRef.current?.(live);
        // A second chart of this market builds its candles from the same trades.
        tradeBus.publish({ market: `${exchange}:${symbol}`, trades: live });
      }
    };

    const take = (incoming: unknown) => {
      const liquidation = parseLiveLiquidation(incoming);
      const pull = liquidation ? null : parseLivePulledWall(incoming);
      const live = liquidation || pull ? null : parseLiveDerivatives(incoming);
      if (pull) {
        if (pull.exchange === exchange && pull.symbol === symbol) arrivedPulls.push(pull);
      } else if (liquidation) {
        if (liquidation.exchange === exchange && liquidation.symbol === symbol) arrivedLiquidations.push(liquidation);
      } else if (live) {
        if (live.exchange === exchange && live.symbol === symbol && modeRef.current === "live") derivativesLive.publish(live);
      } else if (isAlertEvent(incoming)) onAlert(incoming);
      else if (isDataChanged(incoming)) {
        if (incoming.exchange !== exchange || incoming.symbol !== symbol) return;
        liveChangedRef.current?.(incoming);
        tradeBus.publish({ market: `${exchange}:${symbol}`, trades: [], changed: incoming });
      } else if (isBookSnapshot(incoming)) latestBook = incoming;
      else if (isBookRows(incoming)) latestRows = incoming;
      else if (isTapeTrade(incoming)) arrived.push(incoming);
      // Other messages (subscription acknowledgements) are ignored.
    };

    const connect = () => {
      socket = new WebSocket(wsUrl(`/ws/market?symbol=${symbol}&exchange=${exchange}&book_rows=${aggregation}`));
      socket.onopen = () => {
        setStreamStatus("live");
        health.connected();
        // Trades sent while disconnected never arrive, and candle read-backs may have failed:
        // read the window and the forming candle from storage again.
        if (wasOffline) {
          liveResyncRef.current?.();
          tradeBus.publish({ market: `${exchange}:${symbol}`, trades: [], reconnected: true });
        }
        wasOffline = false;
      };
      socket.onmessage = (event) => {
        // A frame still arriving from the previous market's socket is dropped.
        if (stopped) return;
        let incoming: unknown;
        try {
          incoming = JSON.parse(event.data);
        } catch {
          return;
        }
        const batch = incoming as { type?: string; items?: unknown[] };
        if (batch.type === "batch" && Array.isArray(batch.items)) {
          // The server already batches (100 ms): apply now.
          batch.items.forEach(take);
          flush();
        } else {
          take(incoming);
          if (!flushTimer) flushTimer = window.setTimeout(flush, STREAM_FLUSH_MS);
        }
      };
      socket.onclose = () => {
        if (stopped) return;
        wasOffline = true;
        setStreamStatus("offline");
        health.disconnected();
        retry = window.setTimeout(connect, 3_000);
      };
    };
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      window.clearTimeout(flushTimer);
      socket?.close();
    };
  }, [exchange, symbol, aggregation, onAlert, health, tradeBus, derivativesLive]);

  // The browser's clock offset to the server, for latency; re-checked as clocks drift.
  useEffect(() => {
    let active = true;
    const check = () =>
      void measureClock(() => apiJson<{ server_ms: number }>("/api/v1/time", { cache: "no-store" }).then((body) => body.server_ms)).then((clock) => {
        if (active) health.setClock(clock);
      });
    check();
    const timer = window.setInterval(check, 5 * 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [health]);

  // Page shortcuts. Single keys only outside text fields and menus, and not while a dialog is open;
  // the chart handles its own keys (arrows, zoom) when it has focus.
  const dialogOpen = paletteOpen || shortcutsOpen || tourOpen;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k" && !tourOpen) {
        event.preventDefault();
        setShortcutsOpen(false);
        setPaletteOpen((open) => !open);
        return;
      }
      if (dialogOpen || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || typingInto(event.target)) return;
      const key = event.key;
      if (key === "?") setShortcutsOpen(true);
      else if (/^[1-6]$/.test(key)) setIntervalValue(INTERVALS[Number(key) - 1]);
      else if (key === "f" || key === "F") setChartView("footprint");
      else if (key === "l" || key === "L") setChartView("liquidity");
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialogOpen, tourOpen]);

  // First visit on this browser: a short tour, once the chart has something on it.
  const chartShown = data !== null;
  useEffect(() => {
    if (chartShown && !tourSeen()) setTourOpen(true);
  }, [chartShown]);

  useEffect(() => {
    if (!priceMenu) return undefined;
    const close = () => setPriceMenu(null);
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [priceMenu]);

  const bars = useMemo(() => data?.bars ?? [], [data]);
  const stats = useMemo(() => {
    const traded = bars.filter((bar) => bar.rows.length);
    const latest = traded.at(-1);
    let rangeDelta = 0;
    let rangeVolume = 0;
    for (const bar of bars) {
      rangeDelta += numberOrZero(bar.delta);
      rangeVolume += numberOrZero(bar.volume);
    }
    const highs = traded.map((bar) => numberOrZero(bar.high));
    const lows = traded.map((bar) => numberOrZero(bar.low));
    const first = traded[0];
    const change = latest && first ? numberOrZero(latest.close) - numberOrZero(first.open) : 0;
    return {
      latest,
      rangeDelta,
      rangeVolume,
      high: highs.length ? Math.max(...highs) : null,
      low: lows.length ? Math.min(...lows) : null,
      change,
      changePercent: first ? (change / numberOrZero(first.open)) * 100 : 0,
    };
  }, [bars]);
  const profile = data?.session_profiles.at(-1);
  const step = Number(aggregation);
  const indexedHeatmap = useMemo(
    // Needed by the liquidity map and by the book depth pane (in either view).
    () => ((chartView === "liquidity" || panes.includes("depth")) && heatmap ? indexHeatmap(heatmap, step, INTERVAL_SECONDS[interval]) : null),
    [heatmap, chartView, panes, step, interval],
  );
  const sessionRows = useMemo(() => indexProfile(profile, step), [profile, step]);
  const nakedPocs = useMemo(() => findNakedPocs(data?.session_profiles ?? [], bars, step), [data, bars, step]);
  const sessionDay = mode === "replay" ? sessionDayOf(replay.clock) : liveDay;
  // The prior session's levels; a naked POC on the same row is drawn once, as part of them.
  const priorLevels = useMemo(
    () => priorSessionLevels(showPriorSession ? priorSession : null, sessionDay, showNakedPocs ? nakedPocs : EMPTY_LEVELS),
    [showPriorSession, priorSession, sessionDay, showNakedPocs, nakedPocs],
  );
  useEffect(() => {
    const timer = window.setInterval(() => setLiveDay(sessionDayOf(Date.now())), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  // The prior session's profile at the chart's row size: read when the session, market or row size changes.
  useEffect(() => {
    setPriorSession(null);
    if (!showPriorSession || !marketReady || sessionDay <= 0) return undefined;
    let active = true;
    const parameters = new URLSearchParams({ exchange, symbol, aggregation, start: new Date(sessionDay - DAY_MS).toISOString(), end: new Date(sessionDay).toISOString() });
    apiJson(`/api/v1/profile?${parameters.toString()}`, { cache: "no-store" })
      .then((body) => {
        if (active) setPriorSession(parseRangeProfile(body));
      })
      .catch((error: unknown) => {
        failureMessage(error, "Prior session profile");
      });
    return () => {
      active = false;
    };
  }, [showPriorSession, marketReady, exchange, symbol, aggregation, sessionDay]);
  const openInterest = useMemo(() => (panes.includes("oi") ? openInterestSeries(bars.map((bar) => Date.parse(bar.time)), derivatives) : null), [panes, bars, derivatives]);
  const spotPerpLines = useMemo(() => (spotWanted ? spotPerpSeries(bars.map((bar) => Date.parse(bar.time)), spotPerp) : null), [spotWanted, bars, spotPerp]);
  // In a replay the header shows the readings at the replay clock (the last candle's).
  const replayDerivatives = useMemo((): LiveDerivatives | null => {
    const bar = [...(derivatives?.bars ?? [])].reverse().find((item) => item.mark !== null && item.index !== null && item.funding !== null);
    if (!bar) return null;
    const interest = [...(derivatives?.bars ?? [])].reverse().find((item) => item.openInterest !== null)?.openInterest ?? null;
    return { time: bar.time, mark: bar.mark as number, index: bar.index as number, funding: bar.funding as number, nextFunding: bar.nextFunding ?? bar.time, openInterest: interest };
  }, [derivatives]);
  const visibleSignals = useMemo(() => signals.filter((signal) => signalKinds.includes(signal.kind)), [signals, signalKinds]);
  // On the chart: absorption follows its own layer, the other kinds the signals layer.
  const chartSignals = useMemo(
    () => visibleSignals.filter((signal) => (signal.kind === "absorption" ? showAbsorption : showSignals)),
    [visibleSignals, showSignals, showAbsorption],
  );
  const absorptionCount = visibleSignals.filter((signal) => signal.kind === "absorption").length;
  // Outages where trades were recovered by ID only lack the order book; the footprint is complete.
  const tradeGaps = useMemo(() => gaps.filter((gap) => gap.trades_complete !== true), [gaps]);
  const bookOnlyGaps = gaps.length - tradeGaps.length;
  const alertLevels = useMemo(
    () => alertRules.filter((rule) => rule.type === "price" && rule.enabled && rule.exchange === exchange).map((rule) => Number(rule.price)),
    [alertRules, exchange],
  );
  const toggleKind = useCallback(
    (kind: SignalKind) => setSignalKinds((current) => (current.includes(kind) ? current.filter((item) => item !== kind) : [...current, kind])),
    [],
  );
  const focusSignal = useCallback((signal: OrderFlowSignal) => {
    setShowSignals(true);
    setSelectedSignal(signalKey(signal));
    setFocus({ time: Date.parse(signal.time), price: Number(signal.price), nonce: Date.now() });
  }, []);
  // Clicking a marker selects it and shows it in the list; clicking empty chart clears.
  const selectFromChart = useCallback((signal: OrderFlowSignal | null) => {
    setSelectedSignal(signal ? signalKey(signal) : null);
    if (signal) setSideTab("signals");
  }, []);
  const tick = priceTick ? Number(priceTick) : 0.1;
  const onPriceMenu = useCallback(
    (price: number, x: number, y: number) => setPriceMenu({ x, y, price: Math.round(price / tick) * tick }),
    [tick],
  );
  const showNotice = useCallback((message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice((current) => (current === message ? null : current)), TOAST_MS);
  }, []);
  const createPriceAlert = async (price: number) => {
    setPriceMenu(null);
    try {
      await apiJson(`/api/v1/alerts/rules`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "price", exchange, price: price.toFixed(1), direction: "cross", repeat: "once", cooldown_seconds: 0, name: "" }),
      });
      void refreshAlerts();
    } catch (error) {
      showNotice(`Couldn't create the alert. ${failureMessage(error, "alert")}`);
    }
  };

  const replaying = mode === "replay";
  // A second chart is live only; a replay shows the main chart alone.
  const showSplit = split !== null && !replaying;
  // Three failed requests in a row (about 6 s of live polling) before saying anything.
  const reconnecting = dataFailures >= 3;
  const lastPrice = trade ? Number(trade.price) : stats.latest?.close ? Number(stats.latest.close) : null;
  const latestDelta = numberOrZero(stats.latest?.delta);
  const intervalMs = INTERVAL_SECONDS[interval] * 1000;
  const setReplayState = (patch: Partial<Replay>) => {
    replayRef.current = { ...replayRef.current, ...patch };
    setReplay(replayRef.current);
  };
  const startReplay = () => {
    const target = replayTarget ? new Date(replayTarget).getTime() : Date.now() - 2 * 3_600_000;
    if (Number.isFinite(target)) jumpReplay(Math.min(target, Date.now() - 2_000));
  };
  const goLive = () => {
    replayRef.current = { ...replayRef.current, playing: false };
    setReplay(replayRef.current);
    setMode("live");
  };

  // Grouped rows at the current row size (full depth for $1+ rows) drive the ladder, depth chart
  // and book strip; the exact top of book still gives the spread and timestamp.
  const ladderBook = bookRows && Number(bookRows.row_size) === Number(aggregation) ? rowsToBook(bookRows) : book;
  const togglePane = (kind: PaneKind) =>
    setPanes((current) => (current.includes(kind) ? current.filter((item) => item !== kind) : PANE_KINDS.filter((item) => item === kind || current.includes(item))));
  const replayPresets: [string, () => number][] = [
    ["1 hour ago", () => Date.now() - 3_600_000],
    ["4 hours ago", () => Date.now() - 4 * 3_600_000],
    ["Today 00:00 UTC", () => Math.floor(Date.now() / 86_400_000) * 86_400_000],
    ["Yesterday 00:00 UTC", () => Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000],
  ];
  const liquidityView = chartView === "liquidity";
  // Big trades toggles between off and the last threshold used on this market.
  const lastBigTrades = useRef<Record<string, BigTrades>>({});
  const toggleBigTrades = () => {
    if (bigTrades !== "off") lastBigTrades.current[marketKey] = bigTrades;
    setBigTradesBy((current) => ({ ...current, [marketKey]: bigTrades === "off" ? lastBigTrades.current[marketKey] ?? (symbol === DEFAULT_SYMBOL ? DEFAULT_BIG_TRADES : "100") : "off" }));
  };
  const direction = stats.change >= 0 ? "up" : "down";
  const researchHref = `/research?exchange=${exchange}&symbol=${symbol}&interval=${interval}&aggregation=${aggregation}`;
  // The second chart starts on the same market at a contrasting interval: lower ones get 15m
  // context, higher ones 5m detail.
  const toggleSplit = () =>
    setSplit((value) => (value ? null : { exchange, symbol, interval: INTERVAL_SECONDS[interval] >= 900 ? "5m" : "15m", aggregation }));
  const current = useMemo(() => currentWorkspace(workspaces, layout, activeWorkspace), [workspaces, layout, activeWorkspace]);
  const applyWorkspace = (workspace: Workspace<Layout>) => {
    // A layout saved for a market that is no longer recorded keeps the market (and its row size)
    // on screen; for a known market, a row size it no longer offers falls back to its default.
    const target = markets.find((item) => item.exchange === workspace.layout.exchange && item.symbol === workspace.layout.symbol);
    const placement = target
      ? { aggregation: target.display_aggregations.includes(workspace.layout.aggregation) ? workspace.layout.aggregation : target.display_aggregation_default }
      : { exchange, symbol, aggregation };
    applySettings({ ...workspace.layout, ...placement, bigTrades: bigTradesBy, notify, signalTuning, workspaces, workspace: workspace.id });
  };
  const saveLayout = (name: string) => {
    const result = saveWorkspace(workspaces, name, layout);
    if (!result) {
      setNotice(`Layout not saved: give it a name, or delete one of the ${workspaces.length} saved layouts first.`);
      return false;
    }
    setWorkspaces(result.list);
    setActiveWorkspace(result.saved.id);
    return true;
  };
  const deleteLayout = (id: string) => {
    setWorkspaces((list) => list.filter((workspace) => workspace.id !== id));
    if (activeWorkspace === id) setActiveWorkspace(null);
  };
  const commands: Command[] = !paletteOpen ? [] : [
    ...markets.map((item) => ({
      id: `market-${item.exchange}-${item.symbol}`, group: "Market", label: `${item.symbol} PERP`, keywords: `${baseAsset(item.symbol)} ${item.label}`,
      active: item.exchange === exchange && item.symbol === symbol, run: () => { setExchange(item.exchange); setSymbol(item.symbol); },
    })),
    ...INTERVALS.map((value, index) => ({ id: `interval-${value}`, group: "Interval", label: `${value} candles`, keywords: "timeframe", hint: String(index + 1), active: interval === value, run: () => setIntervalValue(value) })),
    { id: "view-footprint", group: "View", label: "Footprint", keywords: "cluster chart", hint: "F", active: !liquidityView, run: () => setChartView("footprint") },
    { id: "view-split", group: "View", label: "Second chart", keywords: "split two charts multi chart compare linked crosshair", active: split !== null, run: toggleSplit },
    { id: "view-liquidity", group: "View", label: "Liquidity map", keywords: "heatmap order book", hint: "L", active: liquidityView, run: () => setChartView("liquidity") },
    { id: "cells-cluster", group: "Cells", label: "Bid × Ask cells", keywords: "footprint cluster", active: !liquidityView && view === "cluster", run: () => { setChartView("footprint"); setView("cluster"); } },
    { id: "cells-profile", group: "Cells", label: "Profile cells", keywords: "footprint hybrid", active: !liquidityView && view === "hybrid", run: () => { setChartView("footprint"); setView("hybrid"); } },
    ...rowSizes.map((value) => ({ id: `rows-${value}`, group: "Rows", label: `${rowSizeLabel(value)} rows`, keywords: "row size price aggregation", active: aggregation === value, run: () => setAggregation(value) })),
    ...HISTORY.map((value) => ({ id: `bars-${value}`, group: "Bars", label: `Load ${value} bars`, keywords: "history", active: history === value, run: () => setHistory(value) })),
    ...PANE_KINDS.map((kind) => ({ id: `pane-${kind}`, group: "Panes", label: `${PANE_CHIP_LABELS[kind]} pane`, active: panes.includes(kind), run: () => togglePane(kind) })),
    { id: "pane-stats", group: "Panes", label: "Bar stats table", active: statsTable, run: () => setStatsTable((value) => !value) },
    { id: "layer-signals", group: "Layers", label: "Signals", keywords: "exhaustion trapped sweep divergence", active: showSignals, run: () => setShowSignals((value) => !value) },
    { id: "signal-tuning", group: "Signals", label: "Tune signals…", keywords: "signal settings thresholds sensitivity tuning absorption exhaustion divergence trapped cooldown", run: () => setTuningOpen(true) },
    { id: "layer-absorption", group: "Layers", label: "Absorption", active: showAbsorption, run: () => setShowAbsorption((value) => !value) },
    { id: "layer-vwap", group: "Layers", label: "VWAP", active: showVwap, run: () => setShowVwap((value) => !value) },
    { id: "layer-naked", group: "Layers", label: "Naked POCs", active: showNakedPocs, run: () => setShowNakedPocs((value) => !value) },
    { id: "layer-liquidations", group: "Layers", label: "Liquidations", keywords: "liqs forced orders longs shorts", active: showLiquidations, run: () => setShowLiquidations((value) => !value) },
    { id: "layer-prior-session", group: "Layers", label: "Prior day POC and value area", keywords: "previous yesterday session poc vah val value area levels", active: showPriorSession, run: () => setShowPriorSession((value) => !value) },
    { id: "layer-pulled-walls", group: "Layers", label: "Pulled walls", keywords: "spoof spoofing pulled cancelled walls orders book", active: showPulledWalls, run: () => setShowPulledWalls((value) => !value) },
    { id: "layer-big", group: "Layers", label: "Big trades", keywords: "bubbles large", active: bigTrades !== "off", run: toggleBigTrades },
    { id: "layer-book", group: "Layers", label: "Live book", keywords: "depth", active: showBook, run: () => setShowBook((value) => !value) },
    { id: "layer-profile", group: "Layers", label: "Session profile", keywords: "volume profile poc", active: showProfile, run: () => setShowProfile((value) => !value) },
    { id: "side-tape", group: "Side panel", label: "Time & sales", keywords: "tape trades", active: sideTab === "tape", run: () => setSideTab("tape") },
    { id: "side-signals", group: "Side panel", label: "Signal list", active: sideTab === "signals", run: () => setSideTab("signals") },
    { id: "side-alerts", group: "Side panel", label: "Alerts", active: sideTab === "alerts", run: () => setSideTab("alerts") },
    ...(replaying ? [{ id: "replay-live", group: "Replay", label: "Back to live", run: goLive }] : []),
    ...replayPresets.map(([label, at]) => ({ id: `replay-${label}`, group: "Replay", label: `Replay from ${label}`, run: () => jumpReplay(Math.min(at(), Date.now() - 2_000)) })),
    { id: "go-research", group: "Go to", label: "Research", keywords: "backtest statistics", run: () => { window.location.href = researchHref; } },
    { id: "help-shortcuts", group: "Help", label: "Keyboard shortcuts and colours", keywords: "keys legend", hint: "?", run: () => setShortcutsOpen(true) },
    ...workspaces.map((workspace) => ({
      id: `layout-${workspace.id}`, group: "Layouts", label: workspace.name, keywords: `workspace ${describeLayout(workspace.layout)}`,
      active: current?.workspace.id === workspace.id, run: () => applyWorkspace(workspace),
    })),
    { id: "help-tour", group: "Help", label: "Take the tour", keywords: "guide intro onboarding", run: () => setTourOpen(true) },
  ];
  const tourSteps: TourStep[] = [
    { target: ".instrument", title: "Market and price", body: "Pick the coin here. The price is the latest trade on Binance futures; the change is since the first bar loaded. Quantities are always in the coin itself." },
    { target: ".view-switch", title: "Footprint or liquidity map", body: "The footprint shows what traded at each price inside every candle: sellers on the left, buyers on the right. The liquidity map shows the resting orders waiting in the book over time. Keys: F, L, and 1 to 6 for the interval." },
    { target: ".chart-wrap canvas", title: "Reading the chart", body: "Drag to pan, scroll to zoom time, and hold ⌘/Ctrl while scrolling to zoom price. Hover any cell for its numbers. Letters under or over a bar are order-flow signals; right-click a price to set an alert." },
    { target: ".draw-tools", title: "Drawing tools", body: "Horizontal lines, trend lines, boxes and range profiles (the volume profile of any span you drag across). A selected trend line or box shows its price change, bars and time. Drawings are saved to your account for each coin and stay put when you change the interval or row size." },
    { target: ".side-tabs", title: "Tape, signals and alerts", body: "Time & sales lists every trade as it happens, with a filter for large orders. Signals lists everything the detector found; click one to jump to it. Alerts notify you here when price, a big order or a signal hits." },
    { target: ".health-button", title: "Live feed and commands", body: `This shows the delay from the exchange to your screen; click it for feed health. Press ${mod}K to search every setting by name, and ? for all the shortcuts. You can take this tour again from ${mod}K.` },
  ];

  return (
    <main className="terminal">
      <header className="topbar">
        <div className="instrument">
          <div className="symbol">
            {markets.length > 1 ? (
              <select
                className="symbol-select"
                aria-label="Market"
                value={marketKey}
                onChange={(event) => {
                  const [nextExchange, nextSymbol] = event.target.value.split(":");
                  setExchange(nextExchange);
                  setSymbol(nextSymbol);
                }}
              >
                {markets.map((item) => (
                  <option key={`${item.exchange}:${item.symbol}`} value={`${item.exchange}:${item.symbol}`}>
                    {item.symbol} PERP
                  </option>
                ))}
              </select>
            ) : (
              <h1 {...tip(HELP.symbol)}>{symbol} <span>PERP</span></h1>
            )}
            <small>{market?.label ?? "Connecting…"}</small>
          </div>
          <div className={`last ${direction}`}>
            <b>{priceText(trade ? trade.price : stats.latest?.close)}</b>
            <span {...tip(HELP.change)}>{stats.latest ? `${stats.change >= 0 ? "+" : ""}${stats.change.toFixed(1)} (${stats.change >= 0 ? "+" : ""}${stats.changePercent.toFixed(2)}%)` : "—"}</span>
          </div>
        </div>

        <div className="toolbar">
          <div className="segmented view-switch" role="radiogroup" aria-label="Chart view">
            <button type="button" role="radio" aria-checked={!liquidityView} className={!liquidityView ? "active" : ""} onClick={() => setChartView("footprint")} {...tip(HELP.footprint)}>Footprint</button>
            <button type="button" role="radio" aria-checked={liquidityView} className={liquidityView ? "active" : ""} onClick={() => setChartView("liquidity")} {...tip(HELP.liquidity)}>Liquidity map</button>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Candle interval" {...tip(HELP.interval)}>
            {INTERVALS.map((value) => (
              <button key={value} type="button" role="radio" aria-checked={interval === value} className={interval === value ? "active" : ""} onClick={() => setIntervalValue(value)}>
                {value}
              </button>
            ))}
          </div>
          <label className="tool-select" {...tip([HELP.rows[0], priceTick ? `${HELP.rows[1]} Rows are whole multiples of the ${rowSizeLabel(priceTick)} tick.` : HELP.rows[1]])}>
            <span>Rows</span>
            <select aria-label="Price row size" value={aggregation} disabled={!rowSizes.length} onChange={(event) => setAggregation(event.target.value)}>
              {(rowSizes.length ? rowSizes : [aggregation]).map((value) => <option key={value} value={value}>{rowSizeLabel(value)}</option>)}
            </select>
          </label>
          <label className="tool-select" {...tip(HELP.bars)}>
            <span>Bars</span>
            <select aria-label="Bars loaded" value={history} onChange={(event) => setHistory(event.target.value as typeof history)}>
              {HISTORY.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          {/* Panes sit in the header row, which has the room; layers and styles get the chart toolbar. */}
          <div className="chartbar-group header-panes" role="group" aria-label="Panes">
            <span className="chartbar-label">Panes</span>
            {PANE_KINDS.map((kind) => (
              <Chip key={kind} on={panes.includes(kind)} onToggle={() => togglePane(kind)} help={HELP[kind]}>{PANE_CHIP_LABELS[kind]}</Chip>
            ))}
            <Chip on={statsTable} onToggle={() => setStatsTable((value) => !value)} help={HELP.stats}>Bar stats</Chip>
          </div>
        </div>

        <div className="toolbar end">
          <Popover label={replaying ? "Replay ⏵" : "⏵ Replay"} help={HELP.replay} active={replaying} align="right">
            <form className="menu-section replay-form" onSubmit={(event) => { event.preventDefault(); startReplay(); }}>
              <h3>Replay from</h3>
              <div className="preset-grid">
                {replayPresets.map(([label, at]) => (
                  <button key={label} type="button" onClick={() => jumpReplay(Math.min(at(), Date.now() - 2_000))}>{label}</button>
                ))}
              </div>
              <label className="slider-row">
                Exact time (local)
                <input type="datetime-local" aria-label="Replay from" value={replayTarget} max={toLocalInput(Date.now())} onChange={(event) => setReplayTarget(event.target.value)} />
              </label>
              <button type="submit" className="primary" disabled={!replayTarget}>Start replay</button>
              <small className="muted">The chart, tape, book and signals show only data stored up to the replay clock.</small>
            </form>
          </Popover>
          {replaying
            ? <button type="button" className="live-button" onClick={goLive}>● Back to live</button>
            : <LiveHealth health={health} status={streamStatus} tradeGaps={tradeGaps.length} bookGaps={bookOnlyGaps} />}
          <a className="nav-link" href={researchHref} {...tip(HELP.research)}>Research</a>
          <UserMenu />
        </div>
      </header>

      <section className="stats">
        <div {...tip(HELP.highLow)}><label>{replaying ? "High / low (to replay time)" : "High / low"}</label><b>{stats.high !== null ? `${priceText(stats.high)} / ${priceText(stats.low)}` : "—"}</b></div>
        <div {...tip(HELP.currentBar)}><label>Current bar</label><b>Vol {formatQuantity(numberOrZero(stats.latest?.volume))} · <span className={latestDelta >= 0 ? "green" : "red"}>Δ {signed(latestDelta)}</span> · {stats.latest?.trades ?? 0} trades</b></div>
        <div {...tip(HELP.loaded)}><label>Loaded {bars.length} bars</label><b>Vol {formatQuantity(stats.rangeVolume)} · <span className={stats.rangeDelta >= 0 ? "green" : "red"}>Δ {signed(stats.rangeDelta)}</span></b></div>
        <div {...tip(HELP.session)}><label>Session POC · VAH · VAL {profile && !profile.complete ? (replaying ? "(to replay time)" : "(developing)") : ""}</label><b className="gold">{priceText(profile?.poc)} · {priceText(profile?.vah)} · {priceText(profile?.val)}</b></div>
        <FundingStat live={derivativesLive} fallback={replayDerivatives} replaying={replaying} asset={asset} />
        <div {...tip(HELP.lastPrint)}><label>Last print</label><b className={trade?.aggressor_side === "BUY" ? "green" : trade ? "red" : ""}>{trade ? `${trade.aggressor_side} ${priceText(trade.price)} × ${trade.quantity}` : "—"}</b></div>
        <div className="status" {...tip(HELP.status)}>
          <label>{replaying ? "Data · replay" : "Data feed"}</label>
          <b className={reconnecting ? "warn" : data ? "good" : "muted"}>
            <i aria-hidden="true" />
            {reconnecting ? "Delayed" : !data ? "Connecting…" : replaying ? "Historical" : "Real-time"}
            {updatedAt && data ? <small>{updatedAt.toLocaleTimeString([], { hour12: false })}</small> : null}
          </b>
        </div>
      </section>


      <section className="chartbar" aria-label="Chart settings">
        {liquidityView ? (
          <div className="chartbar-group">
            <span className="chartbar-label">Style</span>
            <div className="segmented" role="radiogroup" aria-label="Liquidity map style">
              {(Object.keys(LIQUIDITY_STYLES) as LiquidityStyle[]).map((key) => (
                <button key={key} type="button" role="radio" aria-checked={liquidityStyle === key} className={liquidityStyle === key ? "active" : ""} onClick={() => setLiquidityStyle(key)} data-tip-title={LIQUIDITY_STYLES[key].name} data-tip={LIQUIDITY_STYLES[key].description}>
                  {LIQUIDITY_STYLES[key].name}
                </button>
              ))}
            </div>
            {liquidityStyle === "levels" ? (
              <label className="tool-select" {...tip(HELP.swing)}>
                <span>Swing</span>
                <select value={levelSwing} aria-label="Swing length" onChange={(event) => setLevelSwing(Number(event.target.value) as LevelSwing)}>
                  {LEVEL_SWINGS.map((bars) => <option key={bars} value={bars}>{bars} bars</option>)}
                </select>
              </label>
            ) : (
              <label className="tool-select brightness" {...tip(HELP.brightness)}>
                <span>Brightness</span>
                <input type="range" min={0} max={100} step={5} value={brightness} aria-label="Liquidity map brightness" onChange={(event) => setBrightness(Number(event.target.value))} />
              </label>
            )}
            {liquidityStyle !== "cumulative" && liquidityStyle !== "levels" && liquidityStyle !== "walllines" && (
              <label className="tool-select brightness" {...tip([HELP.filter[0], `${HELP.filter[1]} Now: ${liquidityFilter}%.`])}>
                <span>Filter</span>
                <input type="range" min={0} max={MAX_FILTER} step={5} value={liquidityFilter} aria-label="Liquidity map filter" onChange={(event) => setLiquidityFilter(Number(event.target.value))} />
              </label>
            )}
          </div>
        ) : (
          <div className="chartbar-group">
            <span className="chartbar-label">Cells</span>
            <div className="segmented" role="radiogroup" aria-label="Footprint style">
              <button type="button" role="radio" aria-checked={view === "cluster"} className={view === "cluster" ? "active" : ""} onClick={() => setView("cluster")} {...tip(HELP.cluster)}>Bid × Ask</button>
              <button type="button" role="radio" aria-checked={view === "hybrid"} className={view === "hybrid" ? "active" : ""} onClick={() => setView("hybrid")} {...tip(HELP.hybrid)}>Profile</button>
            </div>
          </div>
        )}
        <div className="chartbar-group" role="group" aria-label="Layers">
          <span className="chartbar-label">Layers</span>
          <Chip on={showSignals} onToggle={() => setShowSignals((value) => !value)} help={HELP.signals} count={visibleSignals.length - absorptionCount}>Signals</Chip>
          <Chip on={showAbsorption} onToggle={() => setShowAbsorption((value) => !value)} help={HELP.absorption} count={absorptionCount} short="Absorb.">Absorption</Chip>
          <Chip on={showVwap} onToggle={() => setShowVwap((value) => !value)} help={HELP.vwap}>VWAP</Chip>
          <Chip on={showNakedPocs} onToggle={() => setShowNakedPocs((value) => !value)} help={HELP.nakedPocs} short="nPOCs">Naked POCs</Chip>
          <Chip on={showLiquidations} onToggle={() => setShowLiquidations((value) => !value)} help={HELP.liquidations} short="Liqs">Liquidations</Chip>
          <Chip on={showPulledWalls} onToggle={() => setShowPulledWalls((value) => !value)} help={HELP.pulledWalls} short="Pulls">Pulled walls</Chip>
          <Chip on={showPriorSession} onToggle={() => setShowPriorSession((value) => !value)} help={HELP.priorSession}>Prior day</Chip>
          {!(liquidityView && liquidityStyle === "levels") && (
            <span className={`chip-pair${bigTrades !== "off" ? " on" : ""}`}>
              <Chip on={bigTrades !== "off"} onToggle={toggleBigTrades} help={HELP.bigTrades}>Big trades</Chip>
              {bigTrades !== "off" && (
                <select className="chip-select" aria-label="Big trade threshold" value={bigTrades} onChange={(event) => setBigTradesBy((current) => ({ ...current, [marketKey]: event.target.value as BigTrades }))} {...tip(HELP.bigTrades)}>
                  {BIG_TRADE_OPTIONS.filter((value) => value !== "off").map((value) => <option key={value} value={value}>≥ {value} {asset}</option>)}
                </select>
              )}
            </span>
          )}
          <Chip on={showBook} onToggle={() => setShowBook((value) => !value)} help={HELP.book} short="Book">Live book</Chip>
          <Chip on={showProfile} onToggle={() => setShowProfile((value) => !value)} help={HELP.profile} short="Sess. profile">Session profile</Chip>
        </div>
        <div className="chartbar-group chartbar-end">
          <button
            type="button"
            className={`tool-button${split ? " active" : ""}`}
            aria-pressed={split !== null}
            onClick={toggleSplit}
            data-tip-title="Second chart"
            data-tip={replaying ? "A second chart is live only: it comes back when the replay ends." : "A second live footprint beside this one, with its own market, interval and row size. The crosshair is linked: time always, price on the same market."}
          >
            {split ? "2 charts" : "+ Chart"}
          </button>
          <WorkspaceMenu workspaces={workspaces} current={current} describe={describeLayout} onApply={applyWorkspace} onSave={saveLayout} onDelete={deleteLayout} />
        </div>
      </section>

      <div className="workspace">
        <div className={`charts${showSplit ? " split" : ""}`}>
        <section className="chart-panel">
          <div className="legend">
            {liquidityView ? (
              <>
                <span data-tip-title={LIQUIDITY_STYLES[liquidityStyle].name} data-tip={`${LIQUIDITY_STYLES[liquidityStyle].description}${heatmap?.depth_limit ? ` ${heatmap.depth_limit}` : ""}`}>
                  {liquidityStyle === "bidask" ? <><i className="swatch heat-bid" />Resting bids <i className="swatch heat-ask" />asks</>
                    : liquidityStyle === "walls" ? <><i className="swatch heat-dim" />Smaller · walls: <i className="swatch wall-bid" />bids <i className="swatch wall-ask" />asks</>
                    : liquidityStyle === "cumulative" ? <><i className="swatch heat-bid" />Bid <i className="swatch heat-ask" />ask depth bands from price</>
                    : liquidityStyle === "levels" ? <><i className="swatch level-ask" />Swing highs <i className="swatch level-bid" />lows · run until swept</>
                    : liquidityStyle === "walllines" ? <><i className="swatch level-bid" />Bid <i className="swatch level-ask" />ask walls · ● traded into · × pulled</>
                    : <><i className={`swatch ${liquidityStyle === "thermal" ? "thermal" : "heat"}`} />Resting size (bids + asks)</>}
                  {!heatmap ? " (loading…)" : !heatmap.cells.length ? " (no book data in range)" : ""}
                </span>
                {liquidityStyle !== "levels" && liquidityStyle !== "walllines" && <span data-tip="Each time slice's traded high–low, and the last traded price"><i className="swatch price-path" />Traded price</span>}
                {bigTrades !== "off" && liquidityStyle !== "levels" && <span data-tip="Fills with the same timestamp and side, summed; bubble at the VWAP"><i className="swatch bubble" />≥ {bigTrades} {asset}</span>}
              </>
            ) : (
              <>
                {view === "cluster"
                  ? <span data-tip="Left number = volume sold at the bid (aggressive sellers), right = bought at the ask; bold = diagonal imbalance ≥ 3:1"><i className="swatch bid" />Bid × <i className="swatch ask" />Ask · bold = imbalance</span>
                  : <span data-tip="Bar = volume at price (sell | buy); number = delta; shaded = 70% value area"><i className="swatch bid" />Sell | <i className="swatch ask" />Buy volume · delta</span>}
                <span data-tip="Three or more consecutive imbalances on the same side: aggressive participants committed through several levels; the zone is often defended on a retest."><i className="swatch stack" />Stacked</span>
                <span data-tip="Point of control: the price with the most volume in each bar."><i className="swatch poc" />POC</span>
                {bigTrades !== "off" && <span data-tip="Cell where an aggressive order of at least this size traded: green outline = buyer, red = seller; heavier outline = larger. Hover the cell for each order."><i className="swatch big-cell" />Big trade ≥ {bigTrades} {asset}</span>}
              </>
            )}
            {(showSignals || showAbsorption) && (
              <span className="signal-key" data-tip-title="Signal markers" data-tip="Below the bar = bullish, above = bearish. White outline = aligned with the higher-timeframe flow; dashed = bar still forming. A absorption (ring size = absorbed volume), E exhaustion, T trapped traders, S sweep, D divergence.">
                <i className="pill bullish">▲</i><i className="pill bearish">▼</i> {[showAbsorption && "A", ...(showSignals ? ["E", "T", "S", "D"] : [])].filter(Boolean).join("·")}
              </span>
            )}
            {tradeGaps.length > 0 && <span data-tip="No market data for ≥ 10 s: trades in that time may be missing"><i className="swatch gap" />Feed offline ({tradeGaps.length})</span>}
            {liquidityView && bookOnlyGaps > 0 && <span data-tip="The order book was not recorded for a while, but every trade was recovered by trade ID: the footprint is complete, the heatmap is not.">Book gaps ({bookOnlyGaps}, trades complete)</span>}
            {alertLevels.length > 0 && <span data-tip="Active price alerts on this market, drawn as lines."><i className="swatch alert" />Alerts ({alertLevels.length})</span>}
            {showLiquidations && (
              <span data-tip-title={HELP.liquidations[0]} data-tip={HELP.liquidations[1]}>
                <i className="swatch liq-long" /><i className="swatch liq-short" />Liquidations ({liquidations?.orders.length ?? 0})
              </span>
            )}
            {showPulledWalls && (
              <span data-tip-title={HELP.pulledWalls[0]} data-tip={`${HELP.pulledWalls[1]} ${pulledWalls?.coverage ?? ""}`.trim()}>
                <i className="swatch pull-bid" /><i className="swatch pull-ask" />Pulled walls ({pulledWalls?.walls.length ?? 0})
              </span>
            )}
            <span className="units" data-tip={`Quantities in ${asset}; times in your local time zone.`}>{asset} · {rowSizeLabel(aggregation)} rows</span>
          </div>
          {data === null ? <div className="loading">{reconnecting ? "Connecting to market data…" : `Loading ${liquidityView ? "liquidity map" : "footprint"}…`}</div> : null}
          <Footprint
            asset={asset}
            bars={bars}
            view={view}
            step={step}
            profile={profile}
            heatmap={indexedHeatmap}
            heatmapContrast={brightnessToPercentile(brightness)}
            book={ladderBook}
            livePrice={trade ? Number(trade.price) : null}
            largeOrders={bigTrades === "off" ? EMPTY_ORDERS : largeOrders}
            gaps={tradeGaps}
            intervalSeconds={INTERVAL_SECONDS[interval]}
            signals={chartSignals}
            focus={focus}
            selectedKey={selectedSignal}
            onSelectSignal={selectFromChart}
            alertLevels={alertLevels}
            onPriceMenu={onPriceMenu}
            panes={panes}
            statsTable={statsTable}
            showBook={showBook}
            showProfile={showProfile}
            showVwap={showVwap}
            nakedPocs={priorLevels.naked}
            referenceLevels={priorLevels.levels}
            liquidations={liquidations}
            showLiquidations={showLiquidations}
            pulledWalls={pulledWalls}
            showPulledWalls={showPulledWalls}
            openInterest={openInterest}
            spotPerp={spotPerpLines}
            chartView={chartView}
            liquidityStyle={liquidityStyle}
            liquidityFilter={liquidityFilter / 100}
            levelSwing={levelSwing}
            drawings={drawings}
            onDrawingsChange={changeDrawings}
            rangeProfiles={rangeProfiles}
            crosshair={crosshair}
            chartId="main"
            market={marketKey}
          />
          {replaying && (
            <section className="replay-bar" aria-label="Replay controls">
              <b className="replay-tag">REPLAY</b>
              <button type="button" data-tip="Back one bar" onClick={() => jumpReplay(Math.floor((replay.clock - 1) / intervalMs) * intervalMs)}>⏮</button>
              <button type="button" className="play" aria-label={replay.playing ? "Pause" : "Play"} onClick={() => setReplayState({ playing: !replay.playing })} disabled={replay.clock >= Date.now() - 3_000}>
                {replay.playing ? "⏸ Pause" : "⏵ Play"}
              </button>
              <button type="button" data-tip="Forward to the end of this bar" onClick={() => jumpReplay(Math.min(Date.now() - 2_000, Math.floor(replay.clock / intervalMs) * intervalMs + intervalMs))}>⏭</button>
              <div className="segmented speeds" role="radiogroup" aria-label="Replay speed">
                {REPLAY_SPEEDS.map((value) => (
                  <button key={value} type="button" role="radio" aria-checked={replay.speed === value} className={replay.speed === value ? "active" : ""} onClick={() => setReplayState({ speed: value })}>{value}×</button>
                ))}
              </div>
              <span className="replay-clock" data-tip="Replay time (your local time zone).">{replay.clock ? clockFormat.format(new Date(replay.clock)) : "—"}</span>
              <button type="button" className="live-button" onClick={goLive}>Exit replay</button>
            </section>
          )}
        </section>
        {showSplit && split && (
          <SecondChart
            chart={split}
            onChange={setSplit}
            onClose={() => setSplit(null)}
            markets={markets}
            intervals={INTERVALS}
            intervalSeconds={INTERVAL_SECONDS}
            mainMarket={marketKey}
            mainTrades={tradeBus}
            crosshair={crosshair}
            view={view}
            showSignals={showSignals}
            showAbsorption={showAbsorption}
            signalKinds={signalKinds}
            showVwap={showVwap}
            signalTuning={signalTuning}
            drawings={drawings}
          />
        )}
        </div>
        <aside className="sidebar">
          <DepthLadder book={ladderBook} touch={book} step={step} session={sessionRows} lastPrice={lastPrice} source={bookRows?.source} />
          <DepthChart book={ladderBook} asset={asset} caption={ladderBook !== book && bookRows ? `${rowSizeLabel(aggregation)} rows · ${bookRows.source ?? "full depth"}` : undefined} />
          <div className="segmented side-tabs" role="tablist" aria-label="Sidebar">
            <button role="tab" type="button" aria-selected={sideTab === "tape"} className={sideTab === "tape" ? "active" : ""} onClick={() => setSideTab("tape")} {...tip(HELP.tape)}>Time &amp; sales</button>
            <button role="tab" type="button" aria-selected={sideTab === "signals"} className={sideTab === "signals" ? "active" : ""} onClick={() => setSideTab("signals")} {...tip(HELP.signalsTab)}>Signals ({visibleSignals.length})</button>
            <button role="tab" type="button" aria-selected={sideTab === "alerts"} className={sideTab === "alerts" ? "active" : ""} onClick={() => setSideTab("alerts")} {...tip(HELP.alertsTab)}>
              Alerts ({alertRules.filter((rule) => rule.enabled && rule.exchange === exchange).length})
            </button>
          </div>
          {sideTab === "tape" && <TimeAndSales key={marketKey} trades={tape} live={!replaying && streamStatus === "live"} health={health} exchange={exchange} symbol={symbol} asset={asset} defaultLarge={symbol === DEFAULT_SYMBOL ? "1" : "10"} />}
          {sideTab === "signals" && (
            <section className="side-panel signals" aria-label="Order flow signals">
              <div className="signal-tuning-bar">
                <span data-tip-title={signalTuning ? "Tuned signal settings" : "Default signal settings"} data-tip={signalTuning ? (tuningLabel(signalTuning, tunables) || signalTuning) : "The signals use the standard thresholds."}>
                  {signalTuning ? <><i className="tuned-dot" aria-hidden="true" />Tuned settings</> : "Default settings"}
                </span>
                <button type="button" className="tool-button" onClick={() => setTuningOpen(true)}>Tune…</button>
              </div>
              <SignalList signals={signals} kinds={signalKinds} onToggleKind={toggleKind} onFocus={focusSignal} selectedKey={selectedSignal} />
            </section>
          )}
          {sideTab === "alerts" && (
            <section className="side-panel alerts" aria-label="Alerts">
              <AlertsPanel
                exchange={exchange}
                symbol={symbol}
                marketLabel={market?.label ?? exchange}
                marketLabels={marketLabels}
                interval={interval}
                aggregation={aggregation}
                signalTuning={signalTuning}
                lastPrice={lastPrice}
                rules={alertRules}
                events={alertEvents}
                draft={alertDraft}
                onChanged={() => void refreshAlerts()}
                notify={notify}
                onNotifyChange={setNotify}
              />
            </section>
          )}
        </aside>
      </div>

      {priceMenu && (
        <div className="price-menu" style={{ left: priceMenu.x, top: priceMenu.y }} role="menu" onPointerDown={(event) => event.stopPropagation()}>
          <button type="button" role="menuitem" onClick={() => void createPriceAlert(priceMenu.price)}>⏰ Alert when price crosses {priceText(priceMenu.price)}</button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setAlertDraft({ type: "price", price: priceMenu.price.toFixed(1), nonce: Date.now() });
              setSideTab("alerts");
              setPriceMenu(null);
            }}
          >
            Alert at {priceText(priceMenu.price)} with options…
          </button>
        </div>
      )}

      <div className="toasts" aria-live="polite">
        {notice && (
          <button type="button" className="toast notice" onClick={() => setNotice(null)}>
            <span>{notice}</span>
          </button>
        )}
        {toasts.map((event) => (
          <button key={event.id} type="button" className={`toast ${event.kind}`} onClick={() => { setToasts((current) => current.filter((item) => item.id !== event.id)); setSideTab("alerts"); }}>
            <b>{event.rule_name || "Alert"} · {markets.find((item) => item.exchange === event.exchange)?.label ?? event.exchange}</b>
            <span>{event.message}</span>
          </button>
        ))}
      </div>

      {paletteOpen && <CommandPalette commands={commands} onClose={() => setPaletteOpen(false)} />}
      {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
      {tuningOpen && <SignalTuningDialog tuning={signalTuning} onChange={setSignalTuning} onClose={() => setTuningOpen(false)} signalCount={visibleSignals.length} />}
      {tourOpen && <Tour steps={tourSteps} onClose={() => setTourOpen(false)} />}

      <footer className="statusbar">
        <span>
          Analytics only · no order execution · not financial advice
          <button type="button" className="statusbar-link" onClick={() => setPaletteOpen(true)}><kbd>{mod}K</kbd> Commands</button>
          <button type="button" className="statusbar-link" onClick={() => setShortcutsOpen(true)}><kbd>?</kbd> Shortcuts</button>
          <button type="button" className="statusbar-link" onClick={() => setTourOpen(true)}>Tour</button>
        </span>
        <span>{market?.trade_ids ? `Executed ${market.label} trades; gaps are exact by trade ID and re-fetched after reconnects.` : ""}</span>
      </footer>
    </main>
  );
}
