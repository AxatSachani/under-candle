"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DepthChart } from "./components/depth-chart";
import { DepthLadder } from "./components/depth-ladder";
import { FootprintCanvas } from "./components/footprint-canvas";
import {
  formatQuantity,
  historicalRange,
  indexHeatmap,
  indexProfile,
  isBookSnapshot,
  isFootprintResponse,
  isHeatmapResponse,
  isMarketStatus,
  isSignalList,
  isTapeTrade,
  mergeBars,
  mergeHeatmap,
  mergeLargeOrders,
  mergeSignals,
  mergeTape,
  rowSizeLabel,
  signalKey,
} from "./components/footprint-data";
import type {
  BookSnapshot,
  FeedGap,
  FootprintResponse,
  FootprintView,
  HeatmapResponse,
  LargeOrder,
  OrderFlowSignal,
  SignalKind,
  TapeTrade,
} from "./components/footprint-types";
import { SignalList } from "./components/signal-list";
import { TimeAndSales } from "./components/time-and-sales";

// Book snapshots arrive ~5/s; the footprint must not re-render for them.
const Footprint = memo(FootprintCanvas);
const EMPTY_ORDERS: LargeOrder[] = [];
const EMPTY_SIGNALS: OrderFlowSignal[] = [];

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h"] as const;
const INTERVAL_SECONDS: Record<(typeof INTERVALS)[number], number> = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600 };
const HISTORY = ["50", "100", "200"] as const;
// The full history (and session profile) is re-read periodically; in between only
// the newest two candles are fetched and merged, keeping polling cheap.
const FULL_REFRESH_MS = 60_000;
const LIVE_REFRESH_MS = 2_000;
const LIVE_CANDLES = 2;
const TAPE_LIMIT = 300;
const SETTINGS_KEY = "orderflow.terminal.settings.v1";
const BIG_TRADE_OPTIONS = ["off", "0.5", "1", "2", "5"] as const;
const SIGNAL_KINDS: SignalKind[] = ["absorption", "exhaustion", "trapped_traders", "liquidity_sweep", "delta_divergence"];

type Settings = {
  interval: (typeof INTERVALS)[number];
  aggregation: string;
  history: (typeof HISTORY)[number];
  view: FootprintView;
  showHeatmap: boolean;
  brightness: number;
  bigTrades: (typeof BIG_TRADE_OPTIONS)[number];
  showSignals: boolean;
  signalKinds: SignalKind[];
};

const DEFAULT_SETTINGS: Settings = { interval: "5m", aggregation: "1", history: "100", view: "cluster", showHeatmap: true, brightness: 25, bigTrades: "1", showSignals: true, signalKinds: SIGNAL_KINDS };

// Per-viewer convenience only; storage can be unavailable (private mode), so failures are ignored.
function loadSettings(): Settings {
  try {
    const stored = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? "null") as Partial<Settings> | null;
    if (!stored) return DEFAULT_SETTINGS;
    return {
      interval: INTERVALS.includes(stored.interval as Settings["interval"]) ? (stored.interval as Settings["interval"]) : DEFAULT_SETTINGS.interval,
      aggregation: typeof stored.aggregation === "string" ? stored.aggregation : DEFAULT_SETTINGS.aggregation,
      history: HISTORY.includes(stored.history as Settings["history"]) ? (stored.history as Settings["history"]) : DEFAULT_SETTINGS.history,
      view: stored.view === "hybrid" ? "hybrid" : "cluster",
      showHeatmap: typeof stored.showHeatmap === "boolean" ? stored.showHeatmap : DEFAULT_SETTINGS.showHeatmap,
      brightness: typeof stored.brightness === "number" ? Math.min(100, Math.max(0, stored.brightness)) : DEFAULT_SETTINGS.brightness,
      bigTrades: BIG_TRADE_OPTIONS.includes(stored.bigTrades as Settings["bigTrades"]) ? (stored.bigTrades as Settings["bigTrades"]) : DEFAULT_SETTINGS.bigTrades,
      showSignals: typeof stored.showSignals === "boolean" ? stored.showSignals : DEFAULT_SETTINGS.showSignals,
      signalKinds: Array.isArray(stored.signalKinds)
        ? SIGNAL_KINDS.filter((kind) => (stored.signalKinds as unknown[]).includes(kind))
        : DEFAULT_SETTINGS.signalKinds,
    };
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

const priceText = (value: string | null | undefined): string => {
  if (value === null || value === undefined) return "—";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(Number(value));
};

const signed = (value: number) => (value > 0 ? `+${formatQuantity(value)}` : formatQuantity(value));

export default function Home() {
  const [data, setData] = useState<FootprintResponse | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<"connecting" | "live" | "offline">("connecting");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [interval, setIntervalValue] = useState<(typeof INTERVALS)[number]>("5m");
  // Row sizes come from the API (whole multiples of the instrument tick), so the UI cannot
  // offer a size the backend rejects. "1" is the backend's default and always supported.
  const [aggregation, setAggregation] = useState("1");
  const [rowSizes, setRowSizes] = useState<string[]>([]);
  const [priceTick, setPriceTick] = useState<string | null>(null);
  const [history, setHistory] = useState<(typeof HISTORY)[number]>("100");
  const [view, setView] = useState<FootprintView>("cluster");
  const [trade, setTrade] = useState<TapeTrade | null>(null);
  const [tape, setTape] = useState<TapeTrade[]>([]);
  const [book, setBook] = useState<BookSnapshot | null>(null);
  const [heatmap, setHeatmap] = useState<HeatmapResponse | null>(null);
  const [heatmapError, setHeatmapError] = useState<string | null>(null);
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [brightness, setBrightness] = useState(DEFAULT_SETTINGS.brightness);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [bigTrades, setBigTrades] = useState<Settings["bigTrades"]>(DEFAULT_SETTINGS.bigTrades);
  const [largeOrders, setLargeOrders] = useState<LargeOrder[]>([]);
  const [gaps, setGaps] = useState<FeedGap[]>([]);
  const [signals, setSignals] = useState<OrderFlowSignal[]>([]);
  const [showSignals, setShowSignals] = useState(true);
  const [signalKinds, setSignalKinds] = useState<SignalKind[]>(SIGNAL_KINDS);
  const [focus, setFocus] = useState<{ time: number; price: number; nonce: number } | null>(null);
  const [sideTab, setSideTab] = useState<"tape" | "signals">("tape");
  const [selectedSignal, setSelectedSignal] = useState<string | null>(null);
  // Live trades that arrive before the REST tape seed are held, then de-duplicated against it.
  const tapeSeeded = useRef(false);
  const pendingTape = useRef<TapeTrade[]>([]);
  // Empty string = live. Otherwise a local "YYYY-MM-DDTHH:mm" end time for a historical replay of stored trades.
  const [rangeEnd, setRangeEnd] = useState("");
  const [draftEnd, setDraftEnd] = useState("");

  // Restore the viewer's last layout once on mount, then keep it saved.
  useEffect(() => {
    const saved = loadSettings();
    setIntervalValue(saved.interval);
    setAggregation(saved.aggregation);
    setHistory(saved.history);
    setView(saved.view);
    setShowHeatmap(saved.showHeatmap);
    setBrightness(saved.brightness);
    setBigTrades(saved.bigTrades);
    setShowSignals(saved.showSignals);
    setSignalKinds(saved.signalKinds);
    setSettingsLoaded(true);
  }, []);

  useEffect(() => {
    if (!settingsLoaded) return;
    try {
      const settings: Settings = { interval, aggregation, history, view, showHeatmap, brightness, bigTrades, showSignals, signalKinds };
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // Storage unavailable: settings simply are not remembered.
    }
  }, [settingsLoaded, interval, aggregation, history, view, showHeatmap, brightness, bigTrades, showSignals, signalKinds]);

  useEffect(() => {
    if (!settingsLoaded) return undefined;
    let active = true;
    let fullInFlight = false;
    let liveInFlight = false;
    const limit = Number(history);
    const slices = HEATMAP_SLICES[interval];
    setData(null);
    setHeatmap(null);
    setLargeOrders([]);
    setGaps([]);
    setSignals([]);

    const range = rangeEnd ? historicalRange(rangeEnd, INTERVAL_SECONDS[interval], limit) : null;

    const fetchFootprint = async (candles: number, sessions = true): Promise<FootprintResponse> => {
      const parameters = new URLSearchParams({
        symbol: "BTCUSDT",
        interval,
        candles: String(candles),
        aggregation,
        session_timezone: "UTC",
        session_start_hour: "0",
        sessions: String(sessions),
      });
      if (range) {
        parameters.set("start", range.start);
        parameters.set("end", range.end);
      }
      const response = await fetch(`${API}/api/v1/footprint?${parameters.toString()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Footprint API returned HTTP ${response.status}`);
      const result: unknown = await response.json();
      if (!isFootprintResponse(result)) throw new Error("Footprint API returned an unexpected response");
      return result;
    };

    const fetchHeatmap = async (candles: number): Promise<HeatmapResponse> => {
      const parameters = new URLSearchParams({ symbol: "BTCUSDT", interval, candles: String(candles), aggregation, slices: String(slices) });
      if (range) {
        parameters.set("start", range.start);
        parameters.set("end", range.end);
      }
      const response = await fetch(`${API}/api/v1/heatmap?${parameters.toString()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Heatmap API returned HTTP ${response.status}`);
      const result: unknown = await response.json();
      if (!isHeatmapResponse(result)) throw new Error("Heatmap API returned an unexpected response");
      return result;
    };

    const windowParameters = (candles: number) => {
      const parameters = new URLSearchParams({ symbol: "BTCUSDT", interval, candles: String(candles) });
      if (range) {
        parameters.set("start", range.start);
        parameters.set("end", range.end);
      }
      return parameters;
    };

    // Overlays are optional: a failure keeps the footprint and leaves the overlay empty.
    const fetchOverlays = async (candles: number, includeGaps: boolean) => {
      const requests: Promise<void>[] = [];
      if (bigTrades !== "off") {
        const parameters = windowParameters(candles);
        parameters.set("min_quantity", bigTrades);
        requests.push(
          fetch(`${API}/api/v1/trades/large?${parameters.toString()}`, { cache: "no-store" })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
            .then((body: { orders?: LargeOrder[] }) => {
              if (active && Array.isArray(body.orders)) setLargeOrders((current) => (includeGaps ? body.orders ?? [] : mergeLargeOrders(current, body.orders ?? [])));
            }),
        );
      }
      {
        const parameters = windowParameters(candles);
        parameters.set("aggregation", aggregation);
        requests.push(
          fetch(`${API}/api/v1/signals?${parameters.toString()}`, { cache: "no-store" })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
            .then((body: { signals?: unknown; range?: { start?: string } }) => {
              if (!active || !isSignalList(body.signals)) return;
              const incoming = body.signals;
              const windowStart = body.range?.start ?? "";
              setSignals((current) => (includeGaps || !windowStart ? [...incoming].reverse() : mergeSignals(current, incoming, windowStart)));
            }),
        );
      }
      if (includeGaps) {
        requests.push(
          fetch(`${API}/api/v1/feed/gaps?${windowParameters(candles).toString()}`, { cache: "no-store" })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
            .then((body: { gaps?: FeedGap[] }) => {
              if (active && Array.isArray(body.gaps)) setGaps(body.gaps);
            }),
        );
      }
      await Promise.allSettled(requests);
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
        // The footprint is shown as soon as it arrives; the heatmap and overlays fill in after.
        const heat = fetchHeatmap(limit).then(
          (value) => ({ status: "fulfilled", value }) as const,
          (reason: unknown) => ({ status: "rejected", reason }) as const,
        );
        const result = await fetchFootprint(limit);
        if (!active) return;
        setData(result);
        void heat.then((outcome) => applyHeatmap(outcome, false));
        void fetchOverlays(limit, true);
        setApiError(null);
        setUpdatedAt(new Date());
      } catch (error) {
        handleError(error);
      } finally {
        fullInFlight = false;
      }
    };

    const loadLive = async () => {
      if (liveInFlight || fullInFlight) return;
      liveInFlight = true;
      try {
        const [result, heat] = await Promise.all([fetchFootprint(LIVE_CANDLES, false), fetchHeatmap(LIVE_CANDLES).then(
          (value) => ({ status: "fulfilled", value }) as const,
          (reason: unknown) => ({ status: "rejected", reason }) as const,
        )]);
        if (!active) return;
        applyHeatmap(heat, true);
        void fetchOverlays(LIVE_CANDLES, false);
        setData((current) => (current ? { ...current, bars: mergeBars(current.bars, result.bars, limit) } : current));
        setApiError(null);
        setUpdatedAt(new Date());
      } catch (error) {
        handleError(error);
      } finally {
        liveInFlight = false;
      }
    };

    void loadFull();
    // A historical range is immutable stored data: load once, no polling.
    const fullTimer = range ? 0 : window.setInterval(() => void loadFull(), FULL_REFRESH_MS);
    const liveTimer = range ? 0 : window.setInterval(() => void loadLive(), LIVE_REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(fullTimer);
      window.clearInterval(liveTimer);
    };
  }, [aggregation, history, interval, rangeEnd, settingsLoaded, bigTrades]);

  useEffect(() => {
    let active = true;
    const loadStatus = async () => {
      try {
        const response = await fetch(`${API}/api/v1/market/status`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Market status returned HTTP ${response.status}`);
        const status: unknown = await response.json();
        if (!isMarketStatus(status)) throw new Error("Market status returned an unexpected response");
        if (!active) return;
        setRowSizes(status.display_aggregations);
        setPriceTick(status.price_tick);
        setAggregation((current) => (status.display_aggregations.includes(current) ? current : status.display_aggregation_default));
      } catch (error) {
        if (active) setApiError(error instanceof Error ? error.message : "Market status unavailable");
      }
    };
    void loadStatus();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const seed = async () => {
      try {
        const [tradesResponse, bookResponse] = await Promise.all([
          fetch(`${API}/api/v1/trades/recent?symbol=BTCUSDT&limit=${TAPE_LIMIT}`, { cache: "no-store" }),
          fetch(`${API}/api/v1/orderbook/latest?symbol=BTCUSDT`, { cache: "no-store" }),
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
          const body = (await bookResponse.json()) as { book?: unknown };
          if (active && isBookSnapshot(body.book)) setBook((current) => current ?? (body.book as BookSnapshot));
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
  }, []);

  useEffect(() => {
    let socket: WebSocket | null = null;
    let retry = 0;
    let stopped = false;
    const connect = () => {
      socket = new WebSocket(`${API.replace(/^http/, "ws")}/ws/market?symbol=BTCUSDT`);
      socket.onopen = () => setStreamStatus("live");
      socket.onmessage = (event) => {
        let incoming: unknown;
        try {
          incoming = JSON.parse(event.data);
        } catch {
          return;
        }
        if (isBookSnapshot(incoming)) {
          setBook(incoming);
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
  }, []);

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
  const visibleSignals = useMemo(() => signals.filter((signal) => signalKinds.includes(signal.kind)), [signals, signalKinds]);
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
  const lastPrice = trade ? Number(trade.price) : stats.latest?.close ? Number(stats.latest.close) : null;
  const latestDelta = numberOrZero(stats.latest?.delta);

  return (
    <main className="terminal">
      <header className="topbar">
        <div className="instrument">
          <div>
            <small>COINSWITCH FUTURES · EXCHANGE_2</small>
            <h1>BTCUSDT <span>PERP</span></h1>
          </div>
          <div className={`last ${stats.change >= 0 ? "up" : "down"}`}>
            <b>{priceText(!rangeEnd && trade ? trade.price : stats.latest?.close)}</b>
            <span>{stats.latest ? `${stats.change >= 0 ? "+" : ""}${stats.change.toFixed(1)} (${stats.changePercent.toFixed(2)}%) over loaded range` : "—"}</span>
          </div>
        </div>
        <div className="controls">
          <div className="segmented" role="radiogroup" aria-label="Candle interval">
            {INTERVALS.map((value) => (
              <button key={value} type="button" role="radio" aria-checked={interval === value} className={interval === value ? "active" : ""} onClick={() => setIntervalValue(value)}>
                {value}
              </button>
            ))}
          </div>
          <label>Row size
            <select
              aria-label="Display aggregation"
              title={priceTick ? `Whole multiples of the ${rowSizeLabel(priceTick)} price tick` : undefined}
              value={aggregation}
              disabled={!rowSizes.length}
              onChange={(event) => setAggregation(event.target.value)}
            >
              {(rowSizes.length ? rowSizes : [aggregation]).map((value) => <option key={value} value={value}>{rowSizeLabel(value)}</option>)}
            </select>
          </label>
          <label>History
            <select aria-label="Candles loaded" value={history} onChange={(event) => setHistory(event.target.value as typeof history)}>
              {HISTORY.map((value) => <option key={value} value={value}>{value} bars</option>)}
            </select>
          </label>
          <form
            className="replay"
            onSubmit={(event) => {
              event.preventDefault();
              setRangeEnd(draftEnd);
            }}
          >
            <label>End
              <input type="datetime-local" aria-label="Historical range end" value={draftEnd} max={new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16)} onChange={(event) => setDraftEnd(event.target.value)} />
            </label>
            <button type="submit" disabled={!draftEnd}>Load</button>
            <button type="button" className={rangeEnd ? "" : "active"} onClick={() => { setRangeEnd(""); setDraftEnd(""); }}>
              {rangeEnd ? "Back to live" : "● Live"}
            </button>
          </form>
          <div className="segmented tabs" role="tablist" aria-label="Footprint visualization">
            <button role="tab" type="button" aria-selected={view === "cluster"} className={view === "cluster" ? "active" : ""} onClick={() => setView("cluster")}>Cluster</button>
            <button role="tab" type="button" aria-selected={view === "hybrid"} className={view === "hybrid" ? "active" : ""} onClick={() => setView("hybrid")}>Hybrid</button>
          </div>
          <label title="Mark aggressive orders (fills grouped by timestamp and side) at least this large">Big trades
            <select aria-label="Big trade threshold" value={bigTrades} onChange={(event) => setBigTrades(event.target.value as Settings["bigTrades"])}>
              {BIG_TRADE_OPTIONS.map((value) => <option key={value} value={value}>{value === "off" ? "Off" : `≥ ${value} BTC`}</option>)}
            </select>
          </label>
          <button type="button" className={`toggle${showSignals ? " active" : ""}`} aria-pressed={showSignals} onClick={() => setShowSignals((value) => !value)} title="Absorption, exhaustion, trapped traders, liquidity sweeps, delta divergence">
            Signals {showSignals ? `(${visibleSignals.length})` : "off"}
          </button>
          <div className={`heat-control${showHeatmap ? " on" : ""}`}>
            <button type="button" className={`toggle${showHeatmap ? " active" : ""}`} aria-pressed={showHeatmap} onClick={() => setShowHeatmap((value) => !value)}>
              Heatmap {showHeatmap ? "on" : "off"}
            </button>
            {showHeatmap && (
              <label title="Higher = more cells shown at full intensity (clips at a lower percentile of visible liquidity)">
                Brightness
                <input type="range" min={0} max={100} step={5} value={brightness} aria-label="Heatmap brightness" onChange={(event) => setBrightness(Number(event.target.value))} />
              </label>
            )}
          </div>
        </div>
      </header>

      <section className="stats">
        <div><label>{rangeEnd ? "Historical range high / low" : "Range high / low"}</label><b>{stats.high !== null ? `${priceText(String(stats.high))} / ${priceText(String(stats.low))}` : "—"}</b></div>
        <div><label>Current candle</label><b>Vol {formatQuantity(numberOrZero(stats.latest?.volume))} · <span className={latestDelta >= 0 ? "green" : "red"}>Δ {signed(latestDelta)}</span> · {stats.latest?.trades ?? 0} trades</b></div>
        <div><label>Loaded range ({bars.length} bars)</label><b>Vol {formatQuantity(stats.rangeVolume)} · <span className={stats.rangeDelta >= 0 ? "green" : "red"}>Δ {signed(stats.rangeDelta)}</span></b></div>
        <div><label title="All trades in the UTC session (from 00:00) of the latest loaded bar">Session {profile ? (profile.complete ? "(UTC, complete)" : rangeEnd ? "(UTC, to range end)" : "(UTC, in progress)") : "(UTC)"} POC · VAH · VAL</label><b className="gold">{priceText(profile?.poc)} · {priceText(profile?.vah)} · {priceText(profile?.val)}</b></div>
        <div><label>Last print</label><b className={trade?.aggressor_side === "BUY" ? "green" : trade ? "red" : ""}>{trade ? `${trade.aggressor_side} ${priceText(trade.price)} × ${trade.quantity}` : "—"}</b></div>
        <div className="status">
          <span className={apiError ? "bad" : data ? "good" : ""}>API {apiError ? "error" : data ? "ok" : "loading"}</span>
          <span className={streamStatus === "live" ? "good" : streamStatus === "offline" ? "bad" : ""}>Stream {streamStatus}</span>
          <span>{updatedAt ? `Updated ${updatedAt.toLocaleTimeString([], { hour12: false })}` : ""}</span>
        </div>
      </section>

      {rangeEnd && data && (
        <p className="replay-banner">
          Historical view · {bars.length} bars ending {new Date(rangeEnd).toLocaleString([], { hour12: false })} (local) · not updating
        </p>
      )}
      {apiError && <p className="error-banner" role="alert">{apiError}. Showing the last data received.</p>}

      <div className="workspace">
      <section className="chart-panel">
        <div className="legend">
          {view === "cluster" ? (
            <>
              <span><i className="swatch bid" />Bid = aggressive sell</span>
              <span><i className="swatch ask" />Ask = aggressive buy</span>
              <span><b className="red">Bold</b>/<b className="green">bold</b> = diagonal imbalance ≥ 3:1</span>
            </>
          ) : (
            <>
              <span><i className="swatch bid" />Sell volume</span>
              <span><i className="swatch ask" />Buy volume</span>
              <span title="Number = delta at the level · ■ = diagonal imbalance · shaded = the candle's 70% value area">Delta · ■ imbalance · value area</span>
            </>
          )}
          <span><i className="swatch stack" />Stacked imbalance (3+)</span>
          <span><i className="swatch poc" />POC</span>
          {bigTrades !== "off" && <span title="Fills with the same timestamp and side, summed; bubble at the VWAP"><i className="swatch bubble" />Big order ≥ {bigTrades} BTC</span>}
          {showSignals && (
            <span className="signal-key" title="Markers sit below the candle (bullish) or above it (bearish). White outline = with the higher-timeframe flow; dashed = candle still forming. Dashed lines = untested signal levels.">
              <i className="pill bullish">▲ bullish</i><i className="pill bearish">▼ bearish</i>
              A·E·T·S·D
            </span>
          )}
          {gaps.length > 0 && <span title="No order book snapshot for ≥ 10 s: the feed or this machine was offline"><i className="swatch gap" />Feed offline ({gaps.length})</span>}
          {showHeatmap && (
            <span title="Average resting order book quantity per time slice and price row (top 25 levels per side)">
              <i className="swatch heat-bid" /><i className="swatch heat-ask" />Resting bids / asks{heatmapError ? ` (unavailable: ${heatmapError})` : heatmap && !heatmap.cells.length ? " (no book data in range)" : ""}
            </span>
          )}
          <span className="units" title="Quantities in BTC · times in your local time zone">BTC · {rowSizeLabel(aggregation)} rows{priceTick ? ` (tick ${rowSizeLabel(priceTick)})` : ""}</span>
        </div>
        {data === null && !apiError ? <div className="loading">Loading footprint…</div> : null}
        <Footprint
          bars={bars}
          view={view}
          step={step}
          profile={profile}
          heatmap={indexedHeatmap}
          heatmapContrast={brightnessToPercentile(brightness)}
          book={rangeEnd ? null : book}
          livePrice={rangeEnd || !trade ? null : Number(trade.price)}
          largeOrders={bigTrades === "off" ? EMPTY_ORDERS : largeOrders}
          gaps={gaps}
          intervalSeconds={INTERVAL_SECONDS[interval]}
          signals={showSignals ? visibleSignals : EMPTY_SIGNALS}
          focus={focus}
          selectedKey={selectedSignal}
          onSelectSignal={selectFromChart}
        />
      </section>
      <aside className="sidebar">
        <DepthLadder book={book} step={step} session={sessionRows} lastPrice={lastPrice} />
        <DepthChart book={book} />
        <div className="segmented side-tabs" role="tablist" aria-label="Sidebar">
          <button role="tab" type="button" aria-selected={sideTab === "tape"} className={sideTab === "tape" ? "active" : ""} onClick={() => setSideTab("tape")}>Time &amp; sales</button>
          <button role="tab" type="button" aria-selected={sideTab === "signals"} className={sideTab === "signals" ? "active" : ""} onClick={() => setSideTab("signals")}>Signals ({visibleSignals.length})</button>
        </div>
        {sideTab === "tape" ? (
          <TimeAndSales trades={tape} live={streamStatus === "live"} />
        ) : (
          <section className="side-panel signals" aria-label="Order flow signals">
            <SignalList signals={signals} kinds={signalKinds} onToggleKind={toggleKind} onFocus={focusSignal} selectedKey={selectedSignal} />
          </section>
        )}
      </aside>
      </div>
      <footer>Analytics only · No order execution · Built from executed CoinSwitch trades; the feed has no trade IDs, so gaps during reconnects are possible.</footer>
    </main>
  );
}
