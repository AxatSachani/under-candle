"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertsPanel, type AlertDraft } from "./components/alerts-panel";
import { DepthChart } from "./components/depth-chart";
import { DepthLadder } from "./components/depth-ladder";
import { FootprintCanvas, PANE_LABELS, type PaneKind } from "./components/footprint-canvas";
import { Popover } from "./components/popover";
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
} from "./components/footprint-data";
import type {
  AlertEvent,
  AlertRule,
  BookRows,
  BookSnapshot,
  FeedGap,
  FootprintResponse,
  FootprintView,
  HeatmapResponse,
  LargeOrder,
  Market,
  OrderFlowSignal,
  SignalKind,
  TapeTrade,
} from "./components/footprint-types";
import { SignalList } from "./components/signal-list";
import { UserMenu } from "./components/user-menu";
import { apiFetch, wsUrl } from "./lib/api";
import { TimeAndSales } from "./components/time-and-sales";

// Book snapshots arrive several times a second; the footprint must not re-render for them.
const Footprint = memo(FootprintCanvas);
const EMPTY_ORDERS: LargeOrder[] = [];
const EMPTY_SIGNALS: OrderFlowSignal[] = [];
const EMPTY_LEVELS: { price: number; from: number; label: string }[] = [];

const DEFAULT_EXCHANGE = "BINANCE_USDM";
const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h"] as const;
const INTERVAL_SECONDS: Record<(typeof INTERVALS)[number], number> = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600 };
const HISTORY = ["50", "100", "200"] as const;
// The full history (and session profile) is re-read periodically; in between only
// the newest two candles are fetched and merged, keeping polling cheap.
const FULL_REFRESH_MS = 60_000;
const LIVE_REFRESH_MS = 2_000;
const LIVE_CANDLES = 2;
// A replay advances its clock and re-reads the bars it touched this often.
const REPLAY_TICK_MS = 500;
// Gaps are re-read every this many replay frames.
const REPLAY_GAP_EVERY = 10;
const TAPE_LIMIT = 300;
const TOAST_MS = 10_000;
// v2: new defaults ($10 rows, heatmap off, delta + CVD panes); older saves are not migrated.
const SETTINGS_KEY = "orderflow.terminal.settings.v2";
const PANE_KINDS: PaneKind[] = ["delta", "volume", "cvd"];
// Rows per side of the grouped book (ladder, depth chart, book strip).
const BOOK_ROW_COUNT = 60;
const BIG_TRADE_OPTIONS = ["off", "0.5", "1", "2", "5", "10", "25"] as const;
const SIGNAL_KINDS: SignalKind[] = ["absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"];

type BigTrades = (typeof BIG_TRADE_OPTIONS)[number];
// Binance BTCUSDT prints thousands of 1 BTC fills a day; 10 BTC keeps bubbles meaningful.
const DEFAULT_BIG_TRADES: BigTrades = "10";

type Settings = {
  exchange: string;
  interval: (typeof INTERVALS)[number];
  aggregation: string;
  history: (typeof HISTORY)[number];
  view: FootprintView;
  showHeatmap: boolean;
  brightness: number;
  /** Big-trade threshold per market (typical order sizes differ by venue). */
  bigTrades: Record<string, BigTrades>;
  showSignals: boolean;
  signalKinds: SignalKind[];
  notify: { sound: boolean; desktop: boolean };
  panes: PaneKind[];
  statsTable: boolean;
  showBook: boolean;
  showProfile: boolean;
  showVwap: boolean;
  showNakedPocs: boolean;
};

const DEFAULT_SETTINGS: Settings = {
  exchange: DEFAULT_EXCHANGE, interval: "5m", aggregation: "10", history: "100", view: "cluster", showHeatmap: false, brightness: 25,
  bigTrades: {}, showSignals: true, signalKinds: SIGNAL_KINDS, notify: { sound: true, desktop: false },
  panes: ["delta", "cvd"], statsTable: false, showBook: true, showProfile: true, showVwap: true, showNakedPocs: true,
};

/** Settings from a stored document (account or browser), each field validated. */
function parseSettings(stored: Partial<Settings> | null): Settings {
  try {
    if (!stored || typeof stored !== "object") return DEFAULT_SETTINGS;
    return {
      exchange: typeof stored.exchange === "string" ? stored.exchange : DEFAULT_SETTINGS.exchange,
      interval: INTERVALS.includes(stored.interval as Settings["interval"]) ? (stored.interval as Settings["interval"]) : DEFAULT_SETTINGS.interval,
      aggregation: typeof stored.aggregation === "string" ? stored.aggregation : DEFAULT_SETTINGS.aggregation,
      history: HISTORY.includes(stored.history as Settings["history"]) ? (stored.history as Settings["history"]) : DEFAULT_SETTINGS.history,
      view: stored.view === "hybrid" ? "hybrid" : "cluster",
      showHeatmap: typeof stored.showHeatmap === "boolean" ? stored.showHeatmap : DEFAULT_SETTINGS.showHeatmap,
      brightness: typeof stored.brightness === "number" ? Math.min(100, Math.max(0, stored.brightness)) : DEFAULT_SETTINGS.brightness,
      bigTrades: Object.fromEntries(
        // Older saves held one threshold for a market that is no longer recorded; it is dropped.
        Object.entries(typeof stored.bigTrades === "object" && stored.bigTrades ? stored.bigTrades : {}).filter(
          ([, value]) => BIG_TRADE_OPTIONS.includes(value as BigTrades),
        ),
      ) as Record<string, BigTrades>,
      showSignals: typeof stored.showSignals === "boolean" ? stored.showSignals : DEFAULT_SETTINGS.showSignals,
      signalKinds: Array.isArray(stored.signalKinds)
        ? SIGNAL_KINDS.filter((kind) => (stored.signalKinds as unknown[]).includes(kind))
        : DEFAULT_SETTINGS.signalKinds,
      notify: {
        sound: typeof stored.notify?.sound === "boolean" ? stored.notify.sound : true,
        desktop: typeof stored.notify?.desktop === "boolean" ? stored.notify.desktop : false,
      },
      panes: Array.isArray(stored.panes) ? PANE_KINDS.filter((kind) => (stored.panes as unknown[]).includes(kind)) : DEFAULT_SETTINGS.panes,
      statsTable: typeof stored.statsTable === "boolean" ? stored.statsTable : DEFAULT_SETTINGS.statsTable,
      showBook: typeof stored.showBook === "boolean" ? stored.showBook : DEFAULT_SETTINGS.showBook,
      showProfile: typeof stored.showProfile === "boolean" ? stored.showProfile : DEFAULT_SETTINGS.showProfile,
      showVwap: typeof stored.showVwap === "boolean" ? stored.showVwap : DEFAULT_SETTINGS.showVwap,
      showNakedPocs: typeof stored.showNakedPocs === "boolean" ? stored.showNakedPocs : DEFAULT_SETTINGS.showNakedPocs,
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

/** Brightness 0–100 → the percentile of visible heatmap cells shown at full intensity (99.5% … 80%). */
const brightnessToPercentile = (brightness: number) => 0.995 - (brightness / 100) * 0.195;
// Heatmap time slices per candle (each must divide the interval evenly).
const HEATMAP_SLICES: Record<(typeof INTERVALS)[number], number> = { "1m": 6, "3m": 6, "5m": 10, "15m": 15, "30m": 15, "1h": 12 };

const numberOrZero = (value: string | null | undefined): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const priceText = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined) return "—";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(Number(value));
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

export default function Home() {
  const [data, setData] = useState<FootprintResponse | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<"connecting" | "live" | "offline">("connecting");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [exchange, setExchange] = useState(DEFAULT_EXCHANGE);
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
  const [heatmapError, setHeatmapError] = useState<string | null>(null);
  const [showHeatmap, setShowHeatmap] = useState(DEFAULT_SETTINGS.showHeatmap);
  const [panes, setPanes] = useState<PaneKind[]>(DEFAULT_SETTINGS.panes);
  const [statsTable, setStatsTable] = useState(DEFAULT_SETTINGS.statsTable);
  const [showBook, setShowBook] = useState(DEFAULT_SETTINGS.showBook);
  const [showProfile, setShowProfile] = useState(DEFAULT_SETTINGS.showProfile);
  const [showVwap, setShowVwap] = useState(DEFAULT_SETTINGS.showVwap);
  const [showNakedPocs, setShowNakedPocs] = useState(DEFAULT_SETTINGS.showNakedPocs);
  const [bookRows, setBookRows] = useState<BookRows | null>(null);
  const [brightness, setBrightness] = useState(DEFAULT_SETTINGS.brightness);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [bigTradesBy, setBigTradesBy] = useState<Record<string, BigTrades>>(DEFAULT_SETTINGS.bigTrades);
  const [largeOrders, setLargeOrders] = useState<LargeOrder[]>([]);
  const [gaps, setGaps] = useState<FeedGap[]>([]);
  const [signals, setSignals] = useState<OrderFlowSignal[]>([]);
  const [showSignals, setShowSignals] = useState(true);
  const [signalKinds, setSignalKinds] = useState<SignalKind[]>(SIGNAL_KINDS);
  const [focus, setFocus] = useState<{ time: number; price: number; nonce: number } | null>(null);
  const [sideTab, setSideTab] = useState<"tape" | "signals" | "alerts">("tape");
  const [selectedSignal, setSelectedSignal] = useState<string | null>(null);
  // Live trades that arrive before the REST tape seed are held, then de-duplicated against it.
  const tapeSeeded = useRef(false);
  const pendingTape = useRef<TapeTrade[]>([]);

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

  const [alertRules, setAlertRules] = useState<AlertRule[]>([]);
  const [alertEvents, setAlertEvents] = useState<AlertEvent[]>([]);
  const [toasts, setToasts] = useState<AlertEvent[]>([]);
  const [notify, setNotify] = useState(DEFAULT_SETTINGS.notify);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const [alertDraft, setAlertDraft] = useState<(AlertDraft & { nonce: number }) | null>(null);
  const [priceMenu, setPriceMenu] = useState<{ x: number; y: number; price: number } | null>(null);

  const market = markets.find((item) => item.exchange === exchange) ?? null;
  const marketLabels = useMemo(() => Object.fromEntries(markets.map((item) => [item.exchange, item.label])), [markets]);
  const bigTrades = bigTradesBy[exchange] ?? DEFAULT_BIG_TRADES;
  const rowSizes = market?.display_aggregations ?? [];
  const priceTick = market?.price_tick ?? null;

  const jumpReplay = useCallback((clock: number, playing = false) => {
    replayRef.current = { ...replayRef.current, clock, playing };
    setReplay(replayRef.current);
    setMode("replay");
    setReplaySession((value) => value + 1);
  }, []);

  // Restore the viewer's last layout once on mount, then keep it saved. A link such as
  // /?exchange=…&interval=…&replay=<ISO time> (from the research page) opens a paused replay.
  const applySettings = useCallback((saved: Settings) => {
    setExchange(saved.exchange);
    setIntervalValue(saved.interval);
    setAggregation(saved.aggregation);
    setHistory(saved.history);
    setView(saved.view);
    setShowHeatmap(saved.showHeatmap);
    setBrightness(saved.brightness);
    setBigTradesBy(saved.bigTrades);
    setShowSignals(saved.showSignals);
    setSignalKinds(saved.signalKinds);
    setNotify(saved.notify);
    setPanes(saved.panes);
    setStatsTable(saved.statsTable);
    setShowBook(saved.showBook);
    setShowProfile(saved.showProfile);
    setShowVwap(saved.showVwap);
    setShowNakedPocs(saved.showNakedPocs);
  }, []);

  useEffect(() => {
    const saved = loadLocalSettings();
    const query = new URLSearchParams(window.location.search);
    setExchange(query.get("exchange") ?? saved.exchange);
    const linkedInterval = query.get("interval") as Settings["interval"] | null;
    setIntervalValue(linkedInterval && INTERVALS.includes(linkedInterval) ? linkedInterval : saved.interval);
    setAggregation(query.get("aggregation") ?? saved.aggregation);
    setHistory(saved.history);
    setView(saved.view);
    setShowHeatmap(saved.showHeatmap);
    setBrightness(saved.brightness);
    setBigTradesBy(saved.bigTrades);
    setShowSignals(saved.showSignals);
    setSignalKinds(saved.signalKinds);
    setNotify(saved.notify);
    setPanes(saved.panes);
    setStatsTable(saved.statsTable);
    setShowBook(saved.showBook);
    setShowProfile(saved.showProfile);
    setShowVwap(saved.showVwap);
    setShowNakedPocs(saved.showNakedPocs);
    const linked = Boolean(query.get("interval") || query.get("replay"));
    // The account's settings follow the user across devices (a research link keeps its own view).
    void apiFetch("/api/v1/me/settings", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { settings?: Partial<Settings> } | null) => {
        if (!linked && body?.settings && Object.keys(body.settings).length) applySettings(parseSettings(body.settings));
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
    const settings: Settings = { exchange, interval, aggregation, history, view, showHeatmap, brightness, bigTrades: bigTradesBy, showSignals, signalKinds, notify, panes, statsTable, showBook, showProfile, showVwap, showNakedPocs };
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
  }, [settingsLoaded, exchange, interval, aggregation, history, view, showHeatmap, brightness, bigTradesBy, showSignals, signalKinds, notify, panes, statsTable, showBook, showProfile, showVwap, showNakedPocs]);

  useEffect(() => {
    let active = true;
    const loadMarkets = async () => {
      try {
        const response = await apiFetch(`/api/v1/markets`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Markets returned HTTP ${response.status}`);
        const body = (await response.json()) as { markets?: unknown };
        if (!isMarketList(body.markets)) throw new Error("Markets returned an unexpected response");
        if (active) setMarkets(body.markets);
      } catch (error) {
        if (active) setApiError(error instanceof Error ? error.message : "Markets unavailable");
      }
    };
    void loadMarkets();
    return () => {
      active = false;
    };
  }, []);

  // An unknown exchange (e.g. an old saved setting) falls back to the first market; a row size
  // the market does not offer falls back to its default.
  useEffect(() => {
    if (!markets.length) return;
    const selected = markets.find((item) => item.exchange === exchange);
    if (!selected) {
      setExchange(markets[0].exchange);
      return;
    }
    setAggregation((current) => (selected.display_aggregations.includes(current) ? current : selected.display_aggregation_default));
  }, [markets, exchange]);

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
    const getJson = async (path: string, parameters: URLSearchParams): Promise<unknown> => {
      const response = await apiFetch(`${path}?${parameters.toString()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
      return response.json();
    };
    const base = (candles: number) => new URLSearchParams({ exchange, symbol: "BTCUSDT", interval, candles: String(candles) });

    const fetchFootprint = async (candles: number, sessions: boolean, range: Range): Promise<FootprintResponse> => {
      const parameters = base(candles);
      for (const [key, value] of Object.entries({ aggregation, session_timezone: "UTC", session_start_hour: "0", sessions: String(sessions) })) parameters.set(key, value);
      const result = await getJson("/api/v1/footprint", withRange(parameters, range));
      if (!isFootprintResponse(result)) throw new Error("Footprint API returned an unexpected response");
      return result;
    };

    const fetchHeatmap = async (candles: number, range: Range): Promise<HeatmapResponse> => {
      const parameters = base(candles);
      parameters.set("aggregation", aggregation);
      parameters.set("slices", String(slices));
      const result = await getJson("/api/v1/heatmap", withRange(parameters, range));
      if (!isHeatmapResponse(result)) throw new Error("Heatmap API returned an unexpected response");
      return result;
    };
    const settle = <T,>(promise: Promise<T>) =>
      promise.then((value) => ({ status: "fulfilled", value }) as const, (reason: unknown) => ({ status: "rejected", reason }) as const);

    // Overlays are optional: a failure keeps the footprint and leaves the overlay empty.
    // `replace` swaps the whole window's overlays; otherwise the fetched bars are merged in.
    const fetchOverlays = async (candles: number, replace: boolean, range: Range, includeGaps = replace) => {
      const requests: Promise<void>[] = [];
      if (bigTrades !== "off") {
        const parameters = withRange(base(candles), range);
        parameters.set("min_quantity", bigTrades);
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
        requests.push(
          getJson("/api/v1/signals", parameters).then((body) => {
            const { signals: incoming, range: window } = body as { signals?: unknown; range?: { start?: string } };
            if (!active || !isSignalList(incoming)) return;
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
        getJson("/api/v1/trades/recent", new URLSearchParams({ exchange, symbol: "BTCUSDT", limit: String(TAPE_LIMIT), end: at })),
        getJson("/api/v1/orderbook/latest", new URLSearchParams({ exchange, symbol: "BTCUSDT", at, rows: aggregation, row_count: String(BOOK_ROW_COUNT) })),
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

    // The heatmap is optional: its failure must not hide the footprint.
    const applyHeatmap = (outcome: PromiseSettledResult<HeatmapResponse>, merge: boolean) => {
      if (!active) return;
      if (outcome.status === "rejected") {
        setHeatmapError(outcome.reason instanceof Error ? outcome.reason.message : "Heatmap unavailable");
        return;
      }
      setHeatmapError(null);
      setHeatmap((current) => (merge && current ? mergeHeatmap(current, outcome.value) : outcome.value));
    };

    const handleError = (error: unknown) => {
      if (active) setApiError(error instanceof Error ? error.message : "Footprint API unavailable");
    };

    const loadFull = async () => {
      if (fullInFlight) return;
      fullInFlight = true;
      try {
        const range = replaying ? replayRange(replayRef.current.clock, seconds, limit) : null;
        // The footprint is shown as soon as it arrives; the heatmap and overlays fill in after.
        const heat = settle(fetchHeatmap(limit, range));
        if (replaying) void loadReplayTape(replayRef.current.clock);
        const result = await fetchFootprint(limit, true, range);
        if (!active) return;
        setData(result);
        void heat.then((outcome) => applyHeatmap(outcome, false));
        void fetchOverlays(limit, true, range);
        setApiError(null);
        setUpdatedAt(new Date());
      } catch (error) {
        handleError(error);
      } finally {
        fullInFlight = false;
      }
    };

    // Re-read the newest `candles` bars (ending at `range`, or now) and merge them in.
    const loadRecent = async (candles: number, range: Range, sessions: boolean) => {
      const [result, heat] = await Promise.all([fetchFootprint(candles, sessions, range), settle(fetchHeatmap(candles, range))]);
      if (!active) return;
      applyHeatmap(heat, true);
      setData((current) =>
        current ? { ...current, bars: mergeBars(current.bars, result.bars, limit), session_profiles: sessions ? result.session_profiles : current.session_profiles } : current,
      );
      setApiError(null);
      setUpdatedAt(new Date());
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

    void loadFull();
    if (!replaying) {
      const fullTimer = window.setInterval(() => void loadFull(), FULL_REFRESH_MS);
      const liveTimer = window.setInterval(() => void loadLive(), LIVE_REFRESH_MS);
      return () => {
        active = false;
        window.clearInterval(fullTimer);
        window.clearInterval(liveTimer);
      };
    }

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
    };
  }, [aggregation, history, interval, exchange, marketReady, bigTrades, mode, replaySession]);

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
          apiFetch(`/api/v1/trades/recent?exchange=${exchange}&symbol=BTCUSDT&limit=${TAPE_LIMIT}`, { cache: "no-store" }),
          apiFetch(`/api/v1/orderbook/latest?exchange=${exchange}&symbol=BTCUSDT&rows=${aggregation}&row_count=${BOOK_ROW_COUNT}`, { cache: "no-store" }),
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
  }, [exchange, mode, aggregation]);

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
    const connect = () => {
      socket = new WebSocket(wsUrl(`/ws/market?symbol=BTCUSDT&exchange=${exchange}&book_rows=${aggregation}`));
      socket.onopen = () => setStreamStatus("live");
      socket.onmessage = (event) => {
        let incoming: unknown;
        try {
          incoming = JSON.parse(event.data);
        } catch {
          return;
        }
        if (isAlertEvent(incoming)) {
          onAlert(incoming);
          return;
        }
        // A replay shows stored data at its clock; live prints would mix in the present.
        if (modeRef.current !== "live") return;
        if (isBookSnapshot(incoming)) {
          setBook(incoming);
        } else if (isBookRows(incoming)) {
          setBookRows(incoming);
        } else if (isTapeTrade(incoming)) {
          setTrade(incoming);
          if (tapeSeeded.current) setTape((current) => [incoming, ...current].slice(0, TAPE_LIMIT));
          else pendingTape.current.push(incoming);
        }
        // Other messages (subscription acknowledgements) are ignored.
      };
      socket.onclose = () => {
        if (stopped) return;
        setStreamStatus("offline");
        retry = window.setTimeout(connect, 3_000);
      };
    };
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      socket?.close();
    };
  }, [exchange, aggregation, onAlert]);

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
    () => (showHeatmap && heatmap ? indexHeatmap(heatmap, step, INTERVAL_SECONDS[interval]) : null),
    [heatmap, showHeatmap, step, interval],
  );
  const sessionRows = useMemo(() => indexProfile(profile, step), [profile, step]);
  const nakedPocs = useMemo(() => findNakedPocs(data?.session_profiles ?? [], bars, step), [data, bars, step]);
  const visibleSignals = useMemo(() => signals.filter((signal) => signalKinds.includes(signal.kind)), [signals, signalKinds]);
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
  const createPriceAlert = async (price: number) => {
    setPriceMenu(null);
    try {
      const response = await apiFetch(`/api/v1/alerts/rules`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "price", exchange, price: price.toFixed(1), direction: "cross", repeat: "once", cooldown_seconds: 0, name: "" }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      void refreshAlerts();
    } catch (error) {
      setApiError(`Could not create the alert: ${error instanceof Error ? error.message : "request failed"}`);
    }
  };

  const replaying = mode === "replay";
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
  const layerCount = [showHeatmap, showSignals, bigTrades !== "off", showVwap, showNakedPocs, showBook, showProfile].filter(Boolean).length;
  const direction = stats.change >= 0 ? "up" : "down";

  return (
    <main className="terminal">
      <header className="topbar">
        <div className="instrument">
          <div className="symbol">
            <h1>BTCUSDT <span>PERP</span></h1>
            <small>{market?.label ?? "Connecting…"}</small>
          </div>
          <div className={`last ${direction}`}>
            <b>{priceText(trade ? trade.price : stats.latest?.close)}</b>
            <span title="Change over the loaded bars">{stats.latest ? `${stats.change >= 0 ? "+" : ""}${stats.change.toFixed(1)} (${stats.change >= 0 ? "+" : ""}${stats.changePercent.toFixed(2)}%)` : "—"}</span>
          </div>
        </div>

        <div className="toolbar">
          <div className="segmented" role="radiogroup" aria-label="Candle interval">
            {INTERVALS.map((value) => (
              <button key={value} type="button" role="radio" aria-checked={interval === value} className={interval === value ? "active" : ""} onClick={() => setIntervalValue(value)}>
                {value}
              </button>
            ))}
          </div>
          <label className="tool-select" title={priceTick ? `Price row size: whole multiples of the ${rowSizeLabel(priceTick)} tick` : "Price row size"}>
            <span>Rows</span>
            <select aria-label="Price row size" value={aggregation} disabled={!rowSizes.length} onChange={(event) => setAggregation(event.target.value)}>
              {(rowSizes.length ? rowSizes : [aggregation]).map((value) => <option key={value} value={value}>{rowSizeLabel(value)}</option>)}
            </select>
          </label>
          <div className="segmented" role="radiogroup" aria-label="Footprint style">
            <button type="button" role="radio" aria-checked={view === "cluster"} className={view === "cluster" ? "active" : ""} onClick={() => setView("cluster")} title="Bid × ask numbers per price row">Bid × Ask</button>
            <button type="button" role="radio" aria-checked={view === "hybrid"} className={view === "hybrid" ? "active" : ""} onClick={() => setView("hybrid")} title="Volume profile per candle with delta">Profile</button>
          </div>
          <Popover label={`Layers · ${layerCount}`} title="What is drawn on the chart">
            <div className="menu-section">
              <h3>On the chart</h3>
              <label className="switch-row">
                <input type="checkbox" checked={showHeatmap} onChange={(event) => setShowHeatmap(event.target.checked)} />
                <span><b>Liquidity heatmap</b><small>Average resting bids (blue) and asks (orange) behind the candles</small></span>
              </label>
              {showHeatmap && (
                <label className="slider-row" title="Higher = more cells at full intensity">
                  Brightness
                  <input type="range" min={0} max={100} step={5} value={brightness} aria-label="Heatmap brightness" onChange={(event) => setBrightness(Number(event.target.value))} />
                </label>
              )}
              <label className="switch-row">
                <input type="checkbox" checked={showSignals} onChange={(event) => setShowSignals(event.target.checked)} />
                <span><b>Order-flow signals {showSignals ? `(${visibleSignals.length})` : ""}</b><small>Absorption, exhaustion, trapped traders, sweeps, divergence — filter kinds in the Signals tab</small></span>
              </label>
              <label className="switch-row">
                <input type="checkbox" checked={showVwap} onChange={(event) => setShowVwap(event.target.checked)} />
                <span><b>Session VWAP ±1σ / ±2σ</b><small>Volume-weighted average of exact trade prices since 00:00 UTC, with deviation bands</small></span>
              </label>
              <label className="switch-row">
                <input type="checkbox" checked={showNakedPocs} onChange={(event) => setShowNakedPocs(event.target.checked)} />
                <span><b>Naked POCs</b><small>Earlier sessions&apos; points of control that price has not traded back through</small></span>
              </label>
              <label className="select-row">
                <span><b>Big trades</b><small>Aggressive orders (fills sharing a timestamp and side) as bubbles</small></span>
                <select aria-label="Big trade threshold" value={bigTrades} onChange={(event) => setBigTradesBy((current) => ({ ...current, [exchange]: event.target.value as BigTrades }))}>
                  {BIG_TRADE_OPTIONS.map((value) => <option key={value} value={value}>{value === "off" ? "Off" : `≥ ${value} BTC`}</option>)}
                </select>
              </label>
            </div>
            <div className="menu-section">
              <h3>Beside the chart</h3>
              <label className="switch-row">
                <input type="checkbox" checked={showBook} onChange={(event) => setShowBook(event.target.checked)} />
                <span><b>Live book strip</b><small>Resting liquidity at each row, updated twice a second</small></span>
              </label>
              <label className="switch-row">
                <input type="checkbox" checked={showProfile} onChange={(event) => setShowProfile(event.target.checked)} />
                <span><b>Session volume profile</b><small>Volume at price since 00:00 UTC, with POC and value area</small></span>
              </label>
            </div>
          </Popover>
          <Popover label={`Panes · ${panes.length + (statsTable ? 1 : 0)}`} title="Indicator panes under the chart">
            <div className="menu-section">
              <h3>Under the chart</h3>
              {PANE_KINDS.map((kind) => (
                <label key={kind} className="switch-row">
                  <input type="checkbox" checked={panes.includes(kind)} onChange={() => togglePane(kind)} />
                  <span><b>{PANE_LABELS[kind]}</b><small>{kind === "delta" ? "Buy minus sell volume per bar" : kind === "volume" ? "Volume per bar, coloured by bar direction" : "Cumulative delta since 00:00 UTC"}</small></span>
                </label>
              ))}
              <label className="switch-row">
                <input type="checkbox" checked={statsTable} onChange={(event) => setStatsTable(event.target.checked)} />
                <span><b>Bar statistics table</b><small>Volume, delta, delta %, trades and signals per bar</small></span>
              </label>
            </div>
          </Popover>
          <label className="tool-select" title="Bars loaded">
            <span>Bars</span>
            <select aria-label="Bars loaded" value={history} onChange={(event) => setHistory(event.target.value as typeof history)}>
              {HISTORY.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
        </div>

        <div className="toolbar end">
          <Popover label={replaying ? "Replay ⏵" : "⏵ Replay"} title="Replay stored market data from a past moment" active={replaying} align="right">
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
            : <span className={`live-dot ${streamStatus}`} title={`Stream ${streamStatus}`}>● {streamStatus === "live" ? "Live" : streamStatus === "offline" ? "Offline" : "Connecting"}</span>}
          <a className="nav-link" href={`/research?exchange=${exchange}&interval=${interval}&aggregation=${aggregation}`}>Research</a>
          <UserMenu />
        </div>
      </header>

      <section className="stats">
        <div><label>{replaying ? "High / low (to replay time)" : "High / low"}</label><b>{stats.high !== null ? `${priceText(stats.high)} / ${priceText(stats.low)}` : "—"}</b></div>
        <div><label>Current bar</label><b>Vol {formatQuantity(numberOrZero(stats.latest?.volume))} · <span className={latestDelta >= 0 ? "green" : "red"}>Δ {signed(latestDelta)}</span> · {stats.latest?.trades ?? 0} trades</b></div>
        <div><label>Loaded {bars.length} bars</label><b>Vol {formatQuantity(stats.rangeVolume)} · <span className={stats.rangeDelta >= 0 ? "green" : "red"}>Δ {signed(stats.rangeDelta)}</span></b></div>
        <div><label title="All trades in the UTC session (from 00:00) of the latest loaded bar">Session POC · VAH · VAL {profile && !profile.complete ? (replaying ? "(to replay time)" : "(developing)") : ""}</label><b className="gold">{priceText(profile?.poc)} · {priceText(profile?.vah)} · {priceText(profile?.val)}</b></div>
        <div><label>Last print</label><b className={trade?.aggressor_side === "BUY" ? "green" : trade ? "red" : ""}>{trade ? `${trade.aggressor_side} ${priceText(trade.price)} × ${trade.quantity}` : "—"}</b></div>
        <div className="status">
          <span className={apiError ? "bad" : data ? "good" : ""}>Data {apiError ? "error" : data ? "ok" : "loading"}</span>
          <span>{updatedAt ? `Updated ${updatedAt.toLocaleTimeString([], { hour12: false })}` : ""}</span>
        </div>
      </section>

      {apiError && <p className="error-banner" role="alert">{apiError}. Showing the last data received.</p>}

      <div className="workspace">
        <section className="chart-panel">
          <div className="legend">
            {view === "cluster"
              ? <span title="Left number = volume sold at the bid (aggressive sellers), right = bought at the ask; bold = diagonal imbalance ≥ 3:1"><i className="swatch bid" />Bid × <i className="swatch ask" />Ask · bold = imbalance</span>
              : <span title="Bar = volume at price (sell | buy); number = delta; shaded = 70% value area"><i className="swatch bid" />Sell | <i className="swatch ask" />Buy volume · delta</span>}
            <span><i className="swatch stack" />Stacked</span>
            <span><i className="swatch poc" />POC</span>
            {bigTrades !== "off" && <span title="Fills with the same timestamp and side, summed; bubble at the VWAP"><i className="swatch bubble" />≥ {bigTrades} BTC</span>}
            {showSignals && (
              <span className="signal-key" title="Below the candle = bullish, above = bearish. White outline = with the higher-timeframe flow; dashed = candle still forming.">
                <i className="pill bullish">▲</i><i className="pill bearish">▼</i> A·E·T·S·D
              </span>
            )}
            {showHeatmap && (
              <span title={heatmap?.depth_limit ?? "Average resting order book quantity per time slice and price row"}>
                <i className="swatch heat-bid" /><i className="swatch heat-ask" />Resting liquidity{heatmapError ? ` (unavailable)` : heatmap && !heatmap.cells.length ? " (no book data in range)" : ""}
              </span>
            )}
            {tradeGaps.length > 0 && <span title="No market data for ≥ 10 s: trades in that time may be missing"><i className="swatch gap" />Feed offline ({tradeGaps.length})</span>}
            {bookOnlyGaps > 0 && <span title="The order book was not recorded for a while, but every trade was recovered by trade ID: the footprint is complete, the heatmap is not.">Book gaps ({bookOnlyGaps}, trades complete)</span>}
            {alertLevels.length > 0 && <span><i className="swatch alert" />Alerts ({alertLevels.length})</span>}
            <span className="units" title="Quantities in BTC · times in your local time zone">BTC · {rowSizeLabel(aggregation)} rows</span>
          </div>
          {data === null && !apiError ? <div className="loading">Loading footprint…</div> : null}
          <Footprint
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
            signals={showSignals ? visibleSignals : EMPTY_SIGNALS}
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
            nakedPocs={showNakedPocs ? nakedPocs : EMPTY_LEVELS}
          />
          {replaying && (
            <section className="replay-bar" aria-label="Replay controls">
              <b className="replay-tag">REPLAY</b>
              <button type="button" title="Back one bar" onClick={() => jumpReplay(Math.floor((replay.clock - 1) / intervalMs) * intervalMs)}>⏮</button>
              <button type="button" className="play" aria-label={replay.playing ? "Pause" : "Play"} onClick={() => setReplayState({ playing: !replay.playing })} disabled={replay.clock >= Date.now() - 3_000}>
                {replay.playing ? "⏸ Pause" : "⏵ Play"}
              </button>
              <button type="button" title="Forward to the end of this bar" onClick={() => jumpReplay(Math.min(Date.now() - 2_000, Math.floor(replay.clock / intervalMs) * intervalMs + intervalMs))}>⏭</button>
              <div className="segmented speeds" role="radiogroup" aria-label="Replay speed">
                {REPLAY_SPEEDS.map((value) => (
                  <button key={value} type="button" role="radio" aria-checked={replay.speed === value} className={replay.speed === value ? "active" : ""} onClick={() => setReplayState({ speed: value })}>{value}×</button>
                ))}
              </div>
              <span className="replay-clock" title="Replay time (your local time zone)">{replay.clock ? clockFormat.format(new Date(replay.clock)) : "—"}</span>
              <button type="button" className="live-button" onClick={goLive}>Exit replay</button>
            </section>
          )}
        </section>
        <aside className="sidebar">
          <DepthLadder book={ladderBook} touch={book} step={step} session={sessionRows} lastPrice={lastPrice} source={bookRows?.source} />
          <DepthChart book={ladderBook} caption={ladderBook !== book && bookRows ? `${rowSizeLabel(aggregation)} rows · ${bookRows.source ?? "full depth"}` : undefined} />
          <div className="segmented side-tabs" role="tablist" aria-label="Sidebar">
            <button role="tab" type="button" aria-selected={sideTab === "tape"} className={sideTab === "tape" ? "active" : ""} onClick={() => setSideTab("tape")}>Time &amp; sales</button>
            <button role="tab" type="button" aria-selected={sideTab === "signals"} className={sideTab === "signals" ? "active" : ""} onClick={() => setSideTab("signals")}>Signals ({visibleSignals.length})</button>
            <button role="tab" type="button" aria-selected={sideTab === "alerts"} className={sideTab === "alerts" ? "active" : ""} onClick={() => setSideTab("alerts")}>
              Alerts ({alertRules.filter((rule) => rule.enabled && rule.exchange === exchange).length})
            </button>
          </div>
          {sideTab === "tape" && <TimeAndSales trades={tape} live={!replaying && streamStatus === "live"} />}
          {sideTab === "signals" && (
            <section className="side-panel signals" aria-label="Order flow signals">
              <SignalList signals={signals} kinds={signalKinds} onToggleKind={toggleKind} onFocus={focusSignal} selectedKey={selectedSignal} />
            </section>
          )}
          {sideTab === "alerts" && (
            <section className="side-panel alerts" aria-label="Alerts">
              <AlertsPanel
                exchange={exchange}
                marketLabel={market?.label ?? exchange}
                marketLabels={marketLabels}
                interval={interval}
                aggregation={aggregation}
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
        {toasts.map((event) => (
          <button key={event.id} type="button" className={`toast ${event.kind}`} onClick={() => { setToasts((current) => current.filter((item) => item.id !== event.id)); setSideTab("alerts"); }}>
            <b>{event.rule_name || "Alert"} · {markets.find((item) => item.exchange === event.exchange)?.label ?? event.exchange}</b>
            <span>{event.message}</span>
          </button>
        ))}
      </div>

      <footer className="statusbar">
        <span>Analytics only · no order execution · not financial advice</span>
        <span>{market?.trade_ids ? `Executed ${market.label} trades; gaps are exact by trade ID and re-fetched after reconnects.` : ""}</span>
      </footer>
    </main>
  );
}
