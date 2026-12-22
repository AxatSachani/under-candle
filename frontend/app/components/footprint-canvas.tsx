"use client";

import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { LEVEL_KINDS, SIGNAL_LABELS, bookDepthSeries, cumulativeHeatmap, liquidityLevels, rowIndexOfRawPrice, swingLevels, bookRows, signalKey, formatQuantity, indexBars, indexProfile, mergeGapsForDisplay, percentile, wallThreshold, type IndexedHeatmap, type LiquidityLevel, type SwingLevel } from "./footprint-data";
import { HELP, type Help } from "./help-text";
import type { Liquidations } from "./derivatives-data";
import { pulledWallLines, type PulledWalls } from "./pulled-walls";
import { profileSpan, profileSummary, type RangeProfileState, type ReferenceLevel } from "./range-profiles";
import { typingInto } from "./command-search";
import type { Channel, CrosshairEvent } from "./chart-link";
import { DRAWING_COLOR, DRAWING_NAMES, MAX_DRAWINGS, drawingHandles, hitDrawing, measureText, moveDrawing, newDrawingId, type ChartMap, type Drawing, type DrawingKind, type DrawingPart, type DrawingPoint, type DrawTool } from "./drawings";
import type { BookSnapshot, FeedGap, FootprintBar, FootprintView, LargeOrder, OrderFlowSignal, SessionProfile } from "./footprint-types";

// Layout, in CSS pixels. The canvas backing store is always viewport-sized
// (width × height × DPR ≤ 2), never proportional to the number of price levels.
const PRICE_AXIS_WIDTH = 78;
const PROFILE_WIDTH = 118;
// Latest order book snapshot, drawn between the candles and the session profile.
const LIVE_BOOK_WIDTH = 72;
const TIME_AXIS_HEIGHT = 22;
const SUMMARY_ROW_HEIGHT = 16;
const SUMMARY_LABELS = ["Volume", "Delta", "Delta %", "Trades", "Signals"] as const;
const PANE_HEIGHT = 64;
export type PaneKind = "delta" | "volume" | "cvd" | "depth" | "liq" | "oi" | "spot";
// Book depth pane: resting size within this fraction of the traded price, per side.
export const DEPTH_BAND = 0.001;
export const PANE_LABELS: Record<PaneKind, string> = { delta: "Bar delta", volume: "Volume", cvd: "Session CVD", depth: `Book depth ±${DEPTH_BAND * 100}%`, liq: "Liquidations", oi: "Open interest Δ", spot: "Spot vs perp CVD" };
// The two venues' CVD lines: blue perpetual, pink spot (clear of the buy/sell greens and reds).
const VENUE_COLORS = { perp: "#60a5fa", spot: "#f472b6" } as const;
// Longs liquidated (the exchange sold) and shorts liquidated (it bought): the sell and buy colours,
// drawn as outlined diamonds so they never read as traded cells or trade bubbles.
const LIQUIDATION_COLORS = { long: "#ef4458", short: "#16c784" } as const;
// Pulled walls: crossed hollow squares, by the book side the wall rested on.
const PULLED_WALL_COLORS = { bid: "#38bdf8", ask: "#f59e0b" } as const;
const pulledWallHalf = (usd: number) => clamp(4 + Math.sqrt(usd / 100_000), 4, 9);
const liquidationRadius = (usd: number) => clamp(3 + Math.sqrt(usd / 2_000), 3, 11);
// Resting-liquidity walls labelled with their size on the liquidity map.
const MAX_WALL_LABELS = 10;
const SIGNAL_COLORS = { bullish: "#14a86e", bearish: "#e0435a" } as const;
// How many of the newest level signals draw a level line (older ones only keep their marker).
const MAX_LEVEL_LINES = 12;
const CANDLE_STRIP_WIDTH = 9;
const MAX_DPR = 2;
const ROW_HEIGHT = { min: 2, max: 40, initial: 18 };
const COLUMN_WIDTH = { min: 6, max: 320, initial: { cluster: 124, hybrid: 96 } };
// The liquidity map reads best with much more time on screen than the footprint numbers allow.
const LIQUIDITY_COLUMN_WIDTH = 16;
/** Footprint: traded volume per row (numbers). Liquidity map: resting orders over time. */
export type ChartView = "footprint" | "liquidity";

/** Width taken by the panels right of the candles. */
const sideWidth = (showBook: boolean, showProfile: boolean) => PRICE_AXIS_WIDTH + (showBook ? LIVE_BOOK_WIDTH : 0) + (showProfile ? PROFILE_WIDTH : 0);

const COLORS = {
  background: "#0a0e14",
  profileBackground: "#0d1219",
  grid: "rgba(148, 163, 184, 0.07)",
  separator: "rgba(148, 163, 184, 0.16)",
  axisText: "#8b98aa",
  text: "#dbe3ee",
  dimText: "#4b5563",
  bid: [239, 68, 88] as const,
  ask: [22, 199, 132] as const,
  bidStrong: "#ff5c70",
  askStrong: "#2ff0a6",
  poc: "#f5c542",
  valueArea: "rgba(245, 197, 66, 0.07)",
  crosshair: "rgba(226, 232, 240, 0.35)",
};


type Viewport = {
  rowHeight: number;
  columnWidth: number;
  /** Fractional price-row index displayed at the vertical centre of the plot. */
  centerIndex: number | null;
  /** Pixels the candle axis is panned toward older candles; 0 keeps the latest candle at the right edge. */
  offsetX: number;
  follow: boolean;
};

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** 1234 → "1.2K", 2500000 → "2.5M": for table cells too narrow for the full number. */
const compactNumber = (value: number): string => {
  const magnitude = Math.abs(value);
  if (magnitude >= 1e6) return `${Number((value / 1e6).toFixed(magnitude >= 1e7 ? 0 : 1))}M`;
  if (magnitude >= 1e3) return `${Number((value / 1e3).toFixed(magnitude >= 1e4 ? 0 : 1))}K`;
  return String(Math.round(value));
};

const formatSigned = (value: number): string => (value > 0 ? `+${formatQuantity(value)}` : formatQuantity(value));

const rgba = (rgb: readonly [number, number, number], alpha: number) => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;

/** One dataset (mean resting size per row and time slice), four ways to read it. */
export type LiquidityStyle = "heat" | "thermal" | "bidask" | "walls" | "levels" | "walllines" | "cumulative";
export const LIQUIDITY_STYLES: Record<LiquidityStyle, { name: string; description: string }> = {
  heat: {
    name: "Heat",
    description: "Resting size on one colour scale regardless of side: the cleanest read of where liquidity is concentrated. Spot walls and thin areas at a glance; bids sit below the price line, asks above.",
  },
  thermal: {
    name: "Thermal",
    description: "The classic order-book heatmap palette (navy, cyan, yellow, red). Same data as Heat; best for following the gradual build-up and withdrawal of liquidity.",
  },
  bidask: {
    name: "Bid / Ask",
    description: "Bids blue, asks orange; brighter means more size. Use it when side matters: which side is stacking, and liquidity flipping as price passes through.",
  },
  walls: {
    name: "Walls",
    description: "Only rows at or above full-scale size are coloured; the rest of the book is grey. Isolates significant walls so you can watch whether they hold, get absorbed or are pulled.",
  },
  levels: {
    name: "Levels",
    description: "Swing highs and lows extended until price sweeps them, labelled with the swing candle's volume. Maps resting stop liquidity (buy-side above highs, sell-side below lows) and likely sweep targets.",
  },
  walllines: {
    name: "Wall lines",
    description: "Lasting order-book walls as lines, labelled in coins and USD. ● price traded into the wall, × pulled before price arrived: separates real liquidity from spoofed size.",
  },
  cumulative: {
    name: "Depth bands",
    description: "Cumulative resting size from price outward, in round-size bands. Shows how far price can travel for a given amount of aggressive volume: narrow bands mean a thin book and fast moves.",
  },
};

// Colour scales run from the chart background, so small orders fade out instead of
// painting the whole plot. Intensity is relative to a percentile of the visible cells (the
// Brightness control), so a single very large order does not wash out everything else.
type Stop = [at: number, rgb: [number, number, number]];
const BACKGROUND_RGB: [number, number, number] = [10, 14, 20];
// Perceptually ordered (lightness rises monotonically), close to matplotlib's "inferno".
const HEAT_STOPS: Stop[] = [
  [0, BACKGROUND_RGB],
  [0.12, [27, 12, 65]],
  [0.3, [74, 12, 107]],
  [0.48, [120, 28, 109]],
  [0.64, [187, 55, 84]],
  [0.78, [237, 105, 37]],
  [0.9, [251, 180, 26]],
  [1, [252, 255, 164]],
];
// The classic order-book heatmap scale: navy → cyan → yellow → orange → red → white.
const THERMAL_STOPS: Stop[] = [
  [0, BACKGROUND_RGB],
  [0.25, [10, 36, 72]],
  [0.45, [14, 90, 140]],
  [0.62, [30, 170, 200]],
  [0.76, [236, 222, 70]],
  [0.88, [250, 150, 30]],
  [0.96, [236, 52, 36]],
  [1, [255, 236, 226]],
];
const BID_STOPS: Stop[] = [
  [0, BACKGROUND_RGB],
  [0.35, [18, 52, 120]],
  [0.7, [36, 124, 240]],
  [0.9, [110, 196, 255]],
  [1, [225, 245, 255]],
];
const ASK_STOPS: Stop[] = [
  [0, BACKGROUND_RGB],
  [0.35, [110, 44, 12]],
  [0.7, [232, 112, 24]],
  [0.9, [255, 182, 70]],
  [1, [255, 245, 210]],
];
const GREY_STOPS: Stop[] = [
  [0, BACKGROUND_RGB],
  [1, [70, 80, 96]],
];

function scaleColor(stops: Stop[], share: number): string {
  const t = clamp(share, 0, 1);
  for (let index = 1; index < stops.length; index += 1) {
    const [end, endRgb] = stops[index];
    if (t <= end) {
      const [start, startRgb] = stops[index - 1];
      const f = (t - start) / (end - start);
      const mix = (a: number, b: number) => Math.round(a + (b - a) * f);
      return `rgb(${mix(startRgb[0], endRgb[0])}, ${mix(startRgb[1], endRgb[1])}, ${mix(startRgb[2], endRgb[2])})`;
    }
  }
  const [, rgb] = stops[stops.length - 1];
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}

// Cumulative style: round sizes for the depth bands, and the band shades (nearest band brightest).
const DEPTH_BAND_SIZES = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000];
const DEPTH_BAND_SHADES = [0.86, 0.62, 0.42, 0.2];

/** Up to three round sizes between 10% and 100% of the colour scale. */
const depthBandSizes = (scale: number) => DEPTH_BAND_SIZES.filter((size) => size >= scale * 0.1 && size <= scale).slice(-3);

/** Depth band colour: band 0 is nearest to price (less than the first size). */
const depthBandColor = (side: "bid" | "ask", band: number) =>
  scaleColor(side === "bid" ? BID_STOPS : ASK_STOPS, DEPTH_BAND_SHADES[Math.min(band, DEPTH_BAND_SHADES.length - 1)]);

/** Levels style: bars on each side a swing high or low must beat. */
export const LEVEL_SWINGS = [2, 3, 5, 10] as const;
export type LevelSwing = (typeof LEVEL_SWINGS)[number];

// Line styles: colours per side (bids / swing lows blue, asks / swing highs yellow).
const LEVEL_RGB = { bid: [84, 182, 236], ask: [236, 214, 84] } as const;
// At most this many levels are drawn (the largest), so the chart stays readable.
const MAX_LEVELS = 40;
// Levels style: empty space right of the latest candle for the value labels.
const LEVEL_LABEL_MARGIN = 200;

/** USD amount in K / M / B. */
const formatUsd = (value: number): string =>
  value >= 1e9 ? `$${(value / 1e9).toFixed(2)}B` : value >= 1e6 ? `$${(value / 1e6).toFixed(2)}M` : value >= 1e3 ? `$${(value / 1e3).toFixed(0)}K` : `$${value.toFixed(0)}`;

/** Cell colour for a share of full intensity (≥ 1 = at or above the full-scale size). */
export function liquidityColor(style: LiquidityStyle, side: "bid" | "ask", share: number): string {
  const sideStops = side === "bid" ? BID_STOPS : ASK_STOPS;
  if (style === "bidask") return scaleColor(sideStops, Math.pow(share, 0.85));
  if (style === "walls") return share >= 1 ? scaleColor(sideStops, 0.9) : scaleColor(GREY_STOPS, Math.pow(share, 0.85));
  return scaleColor(style === "thermal" ? THERMAL_STOPS : HEAT_STOPS, share);
}

const svgIcon = (path: string) => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={path} />
  </svg>
);
const ICONS = {
  cursor: svgIcon("M4 2.5l8 5.2-3.6.8 2 4-1.6.8-2-4L4 11.8z"),
  hline: svgIcon("M1.5 8h13M4 8v0M12 8v0"),
  trend: svgIcon("M2.5 13l11-10M2.5 13v0M13.5 3v0"),
  box: svgIcon("M2.5 4h11v8h-11z"),
  profile: svgIcon("M2.5 2.5v11M2.5 4.5h4M2.5 7h9M2.5 9.5h6M2.5 12h2.5"),
  trash: svgIcon("M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5"),
  clear: svgIcon("M3 3l10 10M13 3L3 13"),
};
const DRAW_TOOLS: [DrawTool, string, string, JSX.Element][] = [
  ["cursor", "Cursor", "Pan the chart, and select or move drawings (Esc).", ICONS.cursor],
  ["hline", DRAWING_NAMES.hline, "Click a price to draw a horizontal line (⌥/Alt+H).", ICONS.hline],
  ["trend", DRAWING_NAMES.trend, "Drag, or click two points, to draw a trend line. Selected, it shows the price change, bars and time (⌥/Alt+T).", ICONS.trend],
  ["box", DRAWING_NAMES.box, "Drag, or click two corners, to draw a box. Selected, it shows its price range, bars and time (⌥/Alt+B).", ICONS.box],
  ["profile", DRAWING_NAMES.profile, "Drag across a span of time to draw its volume profile: POC, value area (70%), volume and delta, exact from every trade (⌥/Alt+P).", ICONS.profile],
];

export function FootprintCanvas({
  bars,
  view,
  step,
  profile,
  heatmap = null,
  heatmapContrast = 0.95,
  book = null,
  livePrice = null,
  largeOrders = [],
  gaps = [],
  intervalSeconds,
  signals = [],
  focus = null,
  selectedKey = null,
  onSelectSignal,
  alertLevels = [],
  onPriceMenu,
  panes = ["delta", "cvd"],
  statsTable = false,
  showBook = true,
  showProfile = true,
  showVwap = false,
  nakedPocs = [],
  referenceLevels = [],
  chartView = "footprint",
  liquidityStyle = "heat",
  liquidityFilter = 0,
  levelSwing = 3,
  asset = "BTC",
  drawings = null,
  onDrawingsChange,
  rangeProfiles = null,
  crosshair,
  chartId = "main",
  market = "",
  liquidations = null,
  showLiquidations = true,
  pulledWalls = null,
  showPulledWalls = true,
  openInterest = null,
  spotPerp = null,
}: {
  bars: FootprintBar[];
  view: FootprintView;
  step: number;
  profile: SessionProfile | undefined;
  /** Resting liquidity per time slice, drawn in the liquidity-map view only. */
  heatmap?: IndexedHeatmap | null;
  /** Percentile (0.5–1) of visible heatmap cells that maps to full intensity. */
  heatmapContrast?: number;
  /** Latest order book snapshot for the live-book strip. */
  book?: BookSnapshot | null;
  /** Price of the latest streamed trade; preferred over the polled candle close when present. */
  livePrice?: number | null;
  /** Large aggressive orders, drawn as bubbles on the liquidity map. */
  largeOrders?: LargeOrder[];
  /** Feed outages to shade (no order book stream). */
  gaps?: FeedGap[];
  intervalSeconds: number;
  /** Phase 4 order-flow signals to mark on the chart. */
  signals?: OrderFlowSignal[];
  /** Centre the chart on this time/price (a new `nonce` re-applies the same target). */
  focus?: { time: number; price: number; nonce: number } | null;
  /** signalKey() of the selected signal: highlighted, others dimmed. */
  selectedKey?: string | null;
  /** Called when a marker is clicked (null when the click hits empty chart). */
  onSelectSignal?: (signal: OrderFlowSignal | null) => void;
  /** Prices of active price alerts, drawn as lines. */
  alertLevels?: number[];
  /** Right-click on the price plot: the price under the pointer and the viewport position. */
  onPriceMenu?: (price: number, clientX: number, clientY: number) => void;
  /** Indicator panes under the time axis, top to bottom. */
  panes?: PaneKind[];
  /** Per-candle numbers table under the panes. */
  statsTable?: boolean;
  /** Live order book strip right of the candles. */
  showBook?: boolean;
  /** Session volume profile right of the candles. */
  showProfile?: boolean;
  /** Session VWAP with ±1σ and ±2σ bands. */
  showVwap?: boolean;
  /** Earlier sessions' POCs not traded through since: price row start, session end (ms), label. */
  nakedPocs?: readonly { price: number; from: number; label: string }[];
  /** Fixed levels such as the prior session's POC and value area, drawn from `from` rightwards. */
  referenceLevels?: readonly ReferenceLevel[];
  chartView?: ChartView;
  liquidityStyle?: LiquidityStyle;
  /** Liquidity map lower cut-off: cells under this share of full intensity are not drawn. */
  liquidityFilter?: number;
  levelSwing?: LevelSwing;
  /** The unit quantities are counted in (the market's base asset). */
  asset?: string;
  /** The user's drawings on this market; null while they load (drawing is off until then). */
  drawings?: Drawing[] | null;
  onDrawingsChange?: (drawings: Drawing[]) => void;
  /** The profile of each range-profile drawing, by drawing id. */
  rangeProfiles?: Map<string, RangeProfileState> | null;
  /** Shared with the terminal's other charts: this chart publishes its pointer and draws theirs. */
  crosshair?: Channel<CrosshairEvent>;
  chartId?: string;
  /** "EXCHANGE:SYMBOL": another chart's pointer price is drawn only for the same market. */
  market?: string;
  /** Liquidations in the window: markers on the plot (when shown) and the liquidations pane. */
  liquidations?: Liquidations | null;
  showLiquidations?: boolean;
  /** Pulled walls in the window: markers on the plot (when shown), with their evidence on hover. */
  pulledWalls?: PulledWalls | null;
  showPulledWalls?: boolean;
  /** Open interest per candle (same order as `bars`), for the open interest pane. */
  openInterest?: { value: number | null; change: number | null }[] | null;
  /** Spot and perpetual CVD per candle (same order as `bars`), for the spot vs perp pane. */
  spotPerp?: { perp: number | null; spot: number | null; sessionStart: number }[] | null;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<Viewport>({
    rowHeight: ROW_HEIGHT.initial,
    columnWidth: chartView === "liquidity" ? LIQUIDITY_COLUMN_WIDTH : COLUMN_WIDTH.initial[view],
    centerIndex: null,
    offsetX: 0,
    follow: true,
  });
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  // Hit boxes of the markers drawn in the last frame, for hover and click.
  // Liquidation markers drawn in the last frame, for their tooltips.
  const liquidationMarksRef = useRef<{ x: number; y: number; radius: number; order: Liquidations["orders"][number] }[]>([]);
  const pulledWallMarksRef = useRef<{ x: number; y: number; half: number; wall: PulledWalls["walls"][number] }[]>([]);
  const markerBoxesRef = useRef<{ left: number; top: number; right: number; bottom: number; signal: OrderFlowSignal }[]>([]);
  // "◀ n signals" chips for signals outside the visible candles; a click jumps to the nearest.
  const edgeChipsRef = useRef<{ left: number; top: number; right: number; bottom: number; signal: OrderFlowSignal }[]>([]);
  const scheduleRef = useRef<() => void>(() => undefined);
  const controlsRef = useRef<{ zoomRows: (factor: number) => void; zoomColumns: (factor: number) => void; follow: () => void } | null>(null);
  const [following, setFollowing] = useState(true);
  // Levels style: fit the visible candles' price range on the next frame; the zoom before the
  // fit comes back when another style is chosen.
  const fitRef = useRef(false);
  const beforeFitRef = useRef<{ rowHeight: number; follow: boolean; offsetX: number } | null>(null);
  // Drawing: the active tool, the selected drawing, the one being drawn and the one being dragged.
  const [tool, setToolState] = useState<DrawTool>("cursor");
  const [selectedDrawing, setSelectedDrawingState] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const toolRef = useRef<DrawTool>("cursor");
  const selectedDrawingRef = useRef<string | null>(null);
  // Screen ↔ chart coordinates of the last frame, for the pointer handlers.
  const mapRef = useRef<ChartMap | null>(null);
  // A drawing being placed: the second point follows the pointer until a click (or the end of a drag).
  const pendingRef = useRef<{ drawing: Drawing; downX: number; downY: number; second: boolean } | null>(null);
  // The pointer on another chart (time, and price for the same market), drawn dashed.
  const linkedRef = useRef<CrosshairEvent["point"]>(null);
  const editRef = useRef<{ original: Drawing; current: Drawing; part: DrawingPart; from: DrawingPoint; moved: boolean } | null>(null);
  // These only touch refs and state setters, so the long-lived handlers below can call them.
  const setTool = (next: DrawTool) => {
    toolRef.current = next;
    pendingRef.current = null;
    setToolState(next);
    scheduleRef.current();
  };
  const selectDrawing = (id: string | null) => {
    selectedDrawingRef.current = id;
    setSelectedDrawingState(id);
    scheduleRef.current();
  };
  const removeDrawing = (id: string) => {
    const { drawings: list, onDrawingsChange: change } = dataRef.current;
    if (!list || !change) return;
    change(list.filter((drawing) => drawing.id !== id));
    if (selectedDrawingRef.current === id) selectDrawing(null);
  };

  const indexed = useMemo(() => indexBars(bars, step), [bars, step]);
  const indexedProfile = useMemo(() => indexProfile(profile, step), [profile, step]);
  const displayGaps = useMemo(() => mergeGapsForDisplay(gaps), [gaps]);
  const depthSeries = useMemo(() => (heatmap ? bookDepthSeries(heatmap, step, intervalSeconds, DEPTH_BAND) : []), [heatmap, step, intervalSeconds]);
  const swings = useMemo(() => swingLevels(indexed, levelSwing), [indexed, levelSwing]);
  const cumulative = useMemo(
    () => (heatmap && chartView === "liquidity" && liquidityStyle === "cumulative" ? cumulativeHeatmap(heatmap, step) : null),
    [heatmap, chartView, liquidityStyle, step],
  );
  const lastPrice = useMemo(() => {
    if (livePrice !== null && Number.isFinite(livePrice)) return livePrice;
    for (let index = indexed.length - 1; index >= 0; index -= 1) {
      if (indexed[index].close !== null) return indexed[index].close;
    }
    return null;
  }, [indexed, livePrice]);

  const dataRef = useRef({ indexed, indexedProfile, lastPrice, view, step, heatmap, heatmapContrast, book, largeOrders, gaps: displayGaps, intervalSeconds, signals, focus, selectedKey, onSelectSignal, alertLevels, onPriceMenu, panes, statsTable, showBook, showProfile, showVwap, nakedPocs, referenceLevels, chartView, depthSeries, liquidityStyle, liquidityFilter, cumulative, swings, asset, drawings, onDrawingsChange, rangeProfiles, crosshair, chartId, market, liquidations, showLiquidations, pulledWalls, showPulledWalls, openInterest, spotPerp });
  dataRef.current = { indexed, indexedProfile, lastPrice, view, step, heatmap, heatmapContrast, book, largeOrders, gaps: displayGaps, intervalSeconds, signals, focus, selectedKey, onSelectSignal, alertLevels, onPriceMenu, panes, statsTable, showBook, showProfile, showVwap, nakedPocs, referenceLevels, chartView, depthSeries, liquidityStyle, liquidityFilter, cumulative, swings, asset, drawings, onDrawingsChange, rangeProfiles, crosshair, chartId, market, liquidations, showLiquidations, pulledWalls, showPulledWalls, openInterest, spotPerp };

  useEffect(() => {
    if (!crosshair) return undefined;
    const unsubscribe = crosshair.subscribe((event) => {
      if (event.source === chartId) return;
      linkedRef.current = event.point;
      scheduleRef.current();
    });
    return () => {
      unsubscribe();
      linkedRef.current = null;
    };
  }, [crosshair, chartId]);

  // A different aggregation means a different row index space; re-centre on price.
  useEffect(() => {
    viewportRef.current.centerIndex = null;
    viewportRef.current.follow = true;
    setFollowing(true);
  }, [step]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const next = chartView === "liquidity" ? LIQUIDITY_COLUMN_WIDTH : COLUMN_WIDTH.initial[view];
    // Keep the candle at the centre of the plot where it is when the column width changes;
    // a chart showing the latest candle at the right edge (offset ≤ 0) stays there.
    const canvas = canvasRef.current;
    if (canvas && viewport.columnWidth !== next && viewport.offsetX > 0) {
      const plotWidth = canvas.getBoundingClientRect().width - sideWidth(dataRef.current.showBook, dataRef.current.showProfile);
      const count = dataRef.current.indexed.length;
      const centreFromRight = (viewport.offsetX + plotWidth / 2) / viewport.columnWidth;
      viewport.offsetX = clamp(centreFromRight * next - plotWidth / 2, 0, Math.max(0, count * next - next * 2));
    }
    viewport.columnWidth = next;
    scheduleRef.current();
  }, [view, chartView]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (chartView === "liquidity" && liquidityStyle === "levels") {
      if (!beforeFitRef.current) beforeFitRef.current = { rowHeight: viewport.rowHeight, follow: viewport.follow, offsetX: viewport.offsetX };
      fitRef.current = true;
    } else if (beforeFitRef.current) {
      viewport.rowHeight = beforeFitRef.current.rowHeight;
      viewport.follow = beforeFitRef.current.follow;
      // The label margin goes away again; a chart panned elsewhere since stays where it is.
      if (viewport.offsetX === -LEVEL_LABEL_MARGIN) viewport.offsetX = beforeFitRef.current.offsetX;
      setFollowing(viewport.follow);
      beforeFitRef.current = null;
      fitRef.current = false;
    }
    scheduleRef.current();
  }, [chartView, liquidityStyle]);

  useEffect(() => {
    scheduleRef.current();
  }, [indexed, indexedProfile, lastPrice, heatmap, heatmapContrast, book, largeOrders, displayGaps, signals, selectedKey, alertLevels, panes, statsTable, showBook, showProfile, showVwap, nakedPocs, referenceLevels, chartView, depthSeries, liquidityStyle, liquidityFilter, cumulative, swings, asset, drawings, rangeProfiles, liquidations, showLiquidations, pulledWalls, showPulledWalls, openInterest, spotPerp]);

  // Another market's drawings (or none while they load): nothing half-drawn or selected carries over.
  const drawingsReady = drawings !== null;
  useEffect(() => {
    pendingRef.current = null;
    editRef.current = null;
    selectedDrawingRef.current = null;
    setSelectedDrawingState(null);
    setConfirmClear(false);
    if (!drawingsReady) {
      toolRef.current = "cursor";
      setToolState("cursor");
    }
  }, [drawingsReady]);
  useEffect(() => {
    if (!confirmClear) return undefined;
    const timer = window.setTimeout(() => setConfirmClear(false), 3_000);
    return () => window.clearTimeout(timer);
  }, [confirmClear]);

  // Centre on a signal picked from the list (or linked from research); stop following the
  // live price. Re-applied once bars arrive, since a linked focus is set before they load.
  const hasBars = indexed.length > 0;
  useEffect(() => {
    if (!focus) return;
    const canvas = canvasRef.current;
    const candles = dataRef.current.indexed;
    if (!canvas || !candles.length) return;
    const viewport = viewportRef.current;
    const width = canvas.getBoundingClientRect().width - sideWidth(dataRef.current.showBook, dataRef.current.showProfile);
    const index = Math.round((focus.time - candles[0].time.getTime()) / (intervalSeconds * 1000));
    viewport.offsetX = Math.max(-width / 2, (candles.length - index) * viewport.columnWidth - viewport.columnWidth / 2 - width / 2);
    viewport.centerIndex = focus.price / step;
    viewport.follow = false;
    setFollowing(false);
    scheduleRef.current();
  }, [focus, intervalSeconds, step, hasBars]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    let frame = 0;
    // The canvas box, kept by the ResizeObserver below. Reading it with getBoundingClientRect in
    // every frame forced a style and layout pass whenever the page had just changed.
    let box: { width: number; height: number } | null = null;

    const layout = () => {
      if (!box) {
        const measured = canvas.getBoundingClientRect();
        box = { width: measured.width, height: measured.height };
      }
      const rect = box;
      const { panes: paneKinds, statsTable: stats, showBook: bookOn, showProfile: profileOn } = dataRef.current;
      const bookWidth = bookOn ? LIVE_BOOK_WIDTH : 0;
      const profileWidth = profileOn ? PROFILE_WIDTH : 0;
      const plotWidth = Math.max(1, rect.width - sideWidth(bookOn, profileOn));
      const lowerHeight = TIME_AXIS_HEIGHT + paneKinds.length * PANE_HEIGHT + (stats ? SUMMARY_LABELS.length * SUMMARY_ROW_HEIGHT : 0);
      const plotHeight = Math.max(1, rect.height - lowerHeight);
      return { width: rect.width, height: rect.height, plotWidth, plotHeight, bookWidth, profileWidth };
    };

    const draw = () => {
      frame = 0;
      const { width, height, plotWidth, plotHeight, bookWidth, profileWidth } = layout();
      if (width < 10 || height < 10) return;
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const backingWidth = Math.floor(width * dpr);
      const backingHeight = Math.floor(height * dpr);
      if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
        canvas.width = backingWidth;
        canvas.height = backingHeight;
      }
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.fillStyle = COLORS.background;
      context.fillRect(0, 0, width, height);

      const { indexed: candles, indexedProfile: sessionProfile, lastPrice: last, view: mode, step: priceStep, heatmap: heatmapData, heatmapContrast: contrast, book: liveBook, largeOrders: orders, gaps: outages, intervalSeconds: barSeconds, signals: marks, selectedKey: selected, alertLevels: alerts, panes: paneKinds, statsTable: stats, showVwap: vwapOn, nakedPocs: naked, chartView: chartMode, depthSeries: depth, liquidityStyle: style, liquidityFilter: filter, cumulative: cumulativeBook, swings: swingList, asset: unit } = dataRef.current;
      // The footprint keeps its cells clean; resting liquidity and trade bubbles have their own view.
      const liquidityView = chartMode === "liquidity";
      const liquidity = liquidityView ? heatmapData : null;
      // Line styles draw candles and lines instead of heatmap cells and the price path.
      const lineStyle = liquidityView && (style === "levels" || style === "walllines");
      // The book as drawn: per-row resting size, or its running total out from price.
      const drawn = liquidityView ? (style === "cumulative" ? cumulativeBook : heatmapData) : null;
      // Levels is candles and lines only, like a level indicator; the bubbles would bury the candles.
      const bigOrders = liquidityView && style !== "levels" ? orders : [];
      // The footprint marks big trades on their cell instead, so the numbers stay readable.
      const cellOrders = new Map<string, { candle: number; row: number; buy: number; sell: number; orders: LargeOrder[] }>();
      if (!liquidityView) {
        for (const order of orders) {
          const candle = Math.floor((Date.parse(order.event_time) - (candles[0]?.time.getTime() ?? 0)) / (barSeconds * 1000));
          const row = rowIndexOfRawPrice(Number(order.vwap), priceStep);
          const key = `${candle}:${row}`;
          const cell = cellOrders.get(key) ?? { candle, row, buy: 0, sell: 0, orders: [] };
          if (order.aggressor_side === "BUY") cell.buy += Number(order.quantity);
          else cell.sell += Number(order.quantity);
          cell.orders.push(order);
          cellOrders.set(key, cell);
        }
      }
      const viewport = viewportRef.current;
      const hasTrades = candles.some((candle) => candle.rows.size > 0);
      if (!hasTrades) {
        context.fillStyle = COLORS.axisText;
        context.font = "13px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "top";
        context.fillText("No executed trades in this time window yet.", 52, 18);
        return;
      }

      if (viewport.follow && last !== null) viewport.centerIndex = last / priceStep;
      if (viewport.centerIndex === null) {
        const anchor = [...candles].reverse().find((candle) => candle.close !== null);
        viewport.centerIndex = (anchor?.close ?? 0) / priceStep;
      }

      if (fitRef.current) {
        fitRef.current = false;
        // At the live edge, leave room right of the latest candle for the level labels.
        if (viewport.offsetX <= 0) viewport.offsetX = -LEVEL_LABEL_MARGIN;
        const from = clamp(Math.floor(candles.length - (plotWidth + viewport.offsetX) / viewport.columnWidth), 0, candles.length);
        const to = clamp(Math.ceil(candles.length - viewport.offsetX / viewport.columnWidth), 0, candles.length);
        let high = -Infinity;
        let low = Infinity;
        for (const candle of candles.slice(from, to)) {
          if (candle.high !== null) high = Math.max(high, candle.high);
          if (candle.low !== null) low = Math.min(low, candle.low);
        }
        if (high > low) {
          viewport.rowHeight = clamp((plotHeight * 0.9) / ((high - low) / priceStep + 1), ROW_HEIGHT.min, ROW_HEIGHT.max);
          viewport.centerIndex = (high + low) / 2 / priceStep;
          viewport.follow = false;
          setFollowing(false);
        }
      }

      const { rowHeight, columnWidth } = viewport;
      const center = viewport.centerIndex;
      const midY = plotHeight / 2;
      const yOfPrice = (price: number) => midY - (price / priceStep - center) * rowHeight;
      const rowTop = (index: number) => midY - (index + 1 - center) * rowHeight;
      const topIndex = Math.floor(center + midY / rowHeight);
      const bottomIndex = Math.floor(center - (plotHeight - midY) / rowHeight);
      const count = candles.length;
      const xOfCandle = (index: number) => plotWidth - (count - index) * columnWidth + viewport.offsetX;
      const firstTime = candles[0]?.time.getTime() ?? 0;
      const xOfTime = (time: number) => xOfCandle(0) + ((time - firstTime) / (barSeconds * 1000)) * columnWidth;
      mapRef.current = {
        xOfTime,
        timeOfX: (x: number) => firstTime + ((x - xOfCandle(0)) / columnWidth) * barSeconds * 1000,
        yOfPrice,
        priceOfY: (y: number) => (center + (midY - y) / rowHeight) * priceStep,
        height: plotHeight,
      };
      // The drawings as shown: one being dragged in its new place, one being placed at the end.
      const pending = pendingRef.current;
      const edit = editRef.current;
      const shownDrawings = [
        ...(dataRef.current.drawings ?? []).map((drawing) => (edit && drawing.id === edit.original.id ? edit.current : drawing)),
        ...(pending ? [pending.drawing] : []),
      ];
      const activeDrawing = pending?.drawing.id ?? selectedDrawingRef.current;
      // Area proportional to size; kept small so the liquidity behind stays readable, and no
      // wider than about one bar so narrow bars do not disappear under their bubbles.
      const bubbleMax = clamp(columnWidth * 0.75, 4, 22);
      const bubbleRadius = (quantity: number) => clamp(1.5 + Math.sqrt(quantity) * 2, Math.min(4, bubbleMax), bubbleMax);
      const firstCandle = clamp(Math.floor(count - (plotWidth + viewport.offsetX) / columnWidth), 0, count);
      const lastCandle = clamp(Math.ceil(count - viewport.offsetX / columnWidth), 0, count);
      const fontSize = clamp(Math.floor(rowHeight * 0.62), 8, 12);
      const showNumbers = rowHeight >= 11;

      // ---- Plot: price grid, cells, candles --------------------------------
      context.save();
      context.beginPath();
      context.rect(0, 0, plotWidth, plotHeight);
      context.clip();

      if (rowHeight >= 9) {
        context.strokeStyle = COLORS.grid;
        context.lineWidth = 1;
        context.beginPath();
        for (let index = bottomIndex; index <= topIndex; index += 1) {
          const y = Math.round(rowTop(index)) + 0.5;
          context.moveTo(0, y);
          context.lineTo(plotWidth, y);
        }
        context.stroke();
      }

      // Full-intensity size of the liquidity colour scale (BTC per row), for its legend.
      let heatScale = 0;
      // Cumulative style: the band sizes in use, for the legend.
      let bandSizes: number[] = [];
      // Wall lines style: lasting resting levels (largest MAX_LEVELS), drawn as lines.
      let levels: LiquidityLevel[] = [];
      // Runs of consecutive slices where a row holds at least full-intensity liquidity.
      const walls: { row: number; side: "bid" | "ask"; max: number; end: number; slices: number }[] = [];
      if (drawn) {
        const visible: number[] = [];
        for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
          const slices = drawn.candles.get(candles[candleIndex].time.getTime());
          if (!slices) continue;
          for (const slice of slices) {
            for (let index = bottomIndex; index <= topIndex; index += 1) {
              const cell = slice.get(index);
              if (cell) visible.push(Math.max(cell.bid, cell.ask));
            }
          }
        }
        // Levels reach further down (Brightness 0–100 → the top 0.3%–15% of cells), so the
        // slider can bring in the merely large levels too, not only the extreme ones.
        const fullIntensity = percentile(visible, style === "walllines" ? 1 - (1 - contrast) * 3 : contrast);
        heatScale = fullIntensity;
        bandSizes = depthBandSizes(fullIntensity);
        if (fullIntensity > 0 && style === "walllines" && firstCandle < lastCandle) {
          // Start well before the window so a level shows where it really began.
          const from = candles[Math.max(0, firstCandle - 30)].time.getTime();
          const to = candles[lastCandle - 1].time.getTime() + barSeconds * 1000;
          levels = liquidityLevels(drawn, priceStep, barSeconds, from, to, fullIntensity)
            .sort((left, right) => right.max - left.max)
            .slice(0, MAX_LEVELS);
        }
        if (fullIntensity > 0 && !lineStyle) {
          for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
            const slices = drawn.candles.get(candles[candleIndex].time.getTime());
            if (!slices) continue;
            const x = xOfCandle(candleIndex);
            const sliceWidth = columnWidth / drawn.slicesPerCandle;
            slices.forEach((slice, sliceIndex) => {
              for (let index = bottomIndex; index <= topIndex; index += 1) {
                const cell = slice.get(index);
                if (!cell) continue;
                const quantity = Math.max(cell.bid, cell.ask);
                const side = cell.bid >= cell.ask ? "bid" : "ask";
                if (style === "cumulative") {
                  const band = bandSizes.findIndex((size) => quantity < size);
                  context.fillStyle = depthBandColor(side, band === -1 ? bandSizes.length : band);
                } else {
                  // Lower cut-off: small orders are left out entirely.
                  if (quantity < fullIntensity * filter) continue;
                  context.fillStyle = liquidityColor(style, side, quantity / fullIntensity);
                }
                context.fillRect(x + sliceIndex * sliceWidth, rowTop(index), Math.ceil(sliceWidth), rowHeight);
              }
            });
          }
          // Walls: per row, consecutive slices at or above full intensity, broken by a weaker
          // slice or a slice without book data. A running total has no walls of its own.
          if (style !== "cumulative") {
            const open = new Map<number, (typeof walls)[number]>();
            const sliceWidth = columnWidth / drawn.slicesPerCandle;
            for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
              const slices = drawn.candles.get(candles[candleIndex].time.getTime());
              for (let sliceIndex = 0; sliceIndex < drawn.slicesPerCandle; sliceIndex += 1) {
                const slice = slices?.[sliceIndex];
                const end = xOfCandle(candleIndex) + (sliceIndex + 1) * sliceWidth;
                for (let index = bottomIndex; index <= topIndex; index += 1) {
                  const cell = slice?.get(index);
                  const quantity = cell ? Math.max(cell.bid, cell.ask) : 0;
                  const run = open.get(index);
                  if (cell && quantity >= fullIntensity) {
                    const side = cell.bid >= cell.ask ? "bid" : "ask";
                    if (run && run.side === side) {
                      run.max = Math.max(run.max, quantity);
                      run.end = end;
                      run.slices += 1;
                    } else {
                      if (run) walls.push(run);
                      open.set(index, { row: index, side, max: quantity, end, slices: 1 });
                    }
                  } else if (run) {
                    walls.push(run);
                    open.delete(index);
                  }
                }
              }
            }
            walls.push(...open.values());
          }
        }
      }

      // Feed outages: shaded so they are not mistaken for a market with no trading.
      for (const gap of outages) {
        const left = Math.max(0, xOfTime(gap.start));
        const right = Math.min(plotWidth, xOfTime(gap.end));
        if (right - left < 1) continue;
        context.fillStyle = "rgba(100, 116, 139, 0.16)";
        context.fillRect(left, 0, right - left, plotHeight);
        context.strokeStyle = "rgba(148, 163, 184, 0.28)";
        context.lineWidth = 1;
        context.beginPath();
        for (let offset = -plotHeight; offset < right - left; offset += 14) {
          context.moveTo(left + offset, plotHeight);
          context.lineTo(left + offset + plotHeight, 0);
        }
        context.save();
        context.beginPath();
        context.rect(left, 0, right - left, plotHeight);
        context.clip();
        context.stroke();
        context.restore();
        if (right - left > 70) {
          const duration = (seconds: number) => {
            const minutes = seconds / 60;
            return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m` : minutes >= 1 ? `${Math.round(minutes)}m` : `${Math.round(seconds)}s`;
          };
          const label = gap.outages > 1
            ? `FEED OFFLINE · ${duration(gap.offlineSeconds)} in ${gap.outages} outages`
            : `FEED OFFLINE · ${duration(gap.offlineSeconds)}`;
          context.font = "700 10px Inter, system-ui, sans-serif";
          const labelWidth = Math.min(right - left - 8, context.measureText(label).width + 14);
          context.fillStyle = "rgba(15, 23, 34, 0.92)";
          // Below the zoom controls overlay in the top-left corner.
          context.fillRect((left + right) / 2 - labelWidth / 2, 46, labelWidth, 18);
          context.fillStyle = "#cbd5e1";
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(label, (left + right) / 2, 55, labelWidth - 8);
        }
      }

      if (liquidityView && liquidity && liquidity.prices.length && !lineStyle) {
        // Traded price path over the liquidity: each slice's high–low range, and the last
        // price as a step line (it holds until the next slice's trades).
        const sliceMs = liquidity.sliceSeconds * 1000;
        const sliceWidth = columnWidth / liquidity.slicesPerCandle;
        const visibleFrom = firstTime + (firstCandle - 1) * barSeconds * 1000;
        const visibleTo = firstTime + (lastCandle + 1) * barSeconds * 1000;
        const points = liquidity.prices.filter((point) => point.time >= visibleFrom && point.time < visibleTo);
        context.fillStyle = "rgba(241, 245, 249, 0.3)";
        const rangeWidth = clamp(sliceWidth * 0.45, 1, 4);
        for (const point of points) {
          const left = xOfTime(point.time) + sliceWidth / 2 - rangeWidth / 2;
          const top = yOfPrice(point.high);
          context.fillRect(left, top, rangeWidth, Math.max(1, yOfPrice(point.low) - top));
        }
        const path = new Path2D();
        points.forEach((point, index) => {
          const left = xOfTime(point.time);
          const previous = points[index - 1];
          // A slice without trades (or a feed gap) is not bridged with a diagonal.
          if (!previous || point.time - previous.time > sliceMs * 1.5) path.moveTo(left, yOfPrice(point.open));
          else path.lineTo(left, yOfPrice(previous.close));
          path.lineTo(left, yOfPrice(point.close));
          path.lineTo(left + sliceWidth, yOfPrice(point.close));
        });
        context.lineJoin = "round";
        context.strokeStyle = "rgba(4, 8, 14, 0.9)";
        context.lineWidth = 3.5;
        context.stroke(path);
        context.strokeStyle = "#f8fafc";
        context.lineWidth = 1.5;
        context.stroke(path);
        context.lineWidth = 1;
      }

      if (liquidityView && walls.length) {
        // The largest walls that lasted at least three slices, labelled with their peak size
        // at the right end of the wall; a label that would overlap another is skipped.
        const placed: { left: number; top: number; right: number; bottom: number }[] = [];
        context.font = "700 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textBaseline = "middle";
        context.textAlign = "center";
        // One label per row: a wall that dips briefly is split into runs, only its biggest is labelled.
        const labelledRows = new Set<number>();
        const largest = walls
          .filter((wall) => wall.slices >= 3)
          .sort((left, right) => right.max - left.max)
          .filter((wall) => !labelledRows.has(wall.row) && labelledRows.add(wall.row))
          .slice(0, MAX_WALL_LABELS);
        for (const wall of largest) {
          const text = formatQuantity(wall.max);
          const labelWidth = context.measureText(text).width + 8;
          const centerY = rowTop(wall.row) + rowHeight / 2;
          const box = { left: Math.min(wall.end, plotWidth) - labelWidth - 2, top: centerY - 7, right: Math.min(wall.end, plotWidth) - 2, bottom: centerY + 7 };
          if (box.left < 0 || placed.some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)) continue;
          placed.push(box);
          context.fillStyle = "rgba(5, 8, 12, 0.88)";
          context.beginPath();
          context.roundRect(box.left, box.top, labelWidth, 14, 3);
          context.fill();
          context.strokeStyle = wall.side === "bid" ? "rgba(90, 190, 255, 0.9)" : "rgba(255, 175, 60, 0.9)";
          context.stroke();
          context.fillStyle = wall.side === "bid" ? "#bfe6ff" : "#ffe2b0";
          context.fillText(text, box.left + labelWidth / 2, centerY + 0.5);
        }
      }

      // Wall lines style: one line per lasting level, from where it formed to where it ended (or
      // to the right edge while it still stands); brighter and thicker = larger.
      const levelY = (level: LiquidityLevel) => rowTop(level.row) + rowHeight / 2;
      const levelEnd = (level: LiquidityLevel) => (level.active ? plotWidth : xOfTime(level.last + (liquidity?.sliceSeconds ?? 0) * 1000));
      const levelPeak = levels.reduce((peak, level) => Math.max(peak, level.max), 0);
      const levelShare = (level: LiquidityLevel) => (levelPeak > heatScale ? (level.max - heatScale) / (levelPeak - heatScale) : 1);
      for (const level of [...levels].reverse()) {
        const y = Math.round(levelY(level)) + 0.5;
        const left = xOfTime(level.start);
        const right = levelEnd(level);
        if (right < 0 || left > plotWidth || y < 0 || y > plotHeight) continue;
        const share = levelShare(level);
        const rgb = LEVEL_RGB[level.side];
        context.strokeStyle = rgba(rgb, 0.6 + 0.4 * share);
        context.lineWidth = 1.25 + 1.5 * share;
        context.beginPath();
        context.moveTo(left, y);
        context.lineTo(right, y);
        context.stroke();
        if (level.outcome === "traded") {
          context.fillStyle = rgba(rgb, 1);
          context.beginPath();
          context.arc(right, y, 3, 0, Math.PI * 2);
          context.fill();
        } else if (level.outcome === "pulled") {
          context.strokeStyle = rgba(rgb, 1);
          context.lineWidth = 1.5;
          context.beginPath();
          context.moveTo(right - 3, y - 3);
          context.lineTo(right + 3, y + 3);
          context.moveTo(right + 3, y - 3);
          context.lineTo(right - 3, y + 3);
          context.stroke();
        }
      }
      context.lineWidth = 1;

      // Levels style: swing highs and lows, each from its swing candle to the candle that swept
      // it (or the right edge while it holds); brighter and thicker = more volume.
      const swingX = (index: number) => xOfCandle(index) + columnWidth / 2;
      // Holding levels end where their label starts, just right of the latest candle.
      const swingLabelX = Math.min(plotWidth - 140, xOfCandle(count) + 6);
      const swingRight = (level: SwingLevel) => (level.sweptAt === null ? Math.max(swingLabelX, swingX(level.index)) : swingX(level.sweptAt));
      const swings = liquidityView && style === "levels"
        ? swingList.filter((level) => swingRight(level) >= 0 && swingX(level.index) <= plotWidth)
        : [];
      const swingPeak = swings.reduce((peak, level) => Math.max(peak, level.volume * level.price), 0);
      const swingShare = (level: SwingLevel) => (swingPeak > 0 ? (level.volume * level.price) / swingPeak : 1);
      for (const level of [...swings].sort((left, right) => left.volume - right.volume)) {
        const y = Math.round(yOfPrice(level.price)) + 0.5;
        if (y < 0 || y > plotHeight) continue;
        const share = swingShare(level);
        const rgb = LEVEL_RGB[level.side === "high" ? "ask" : "bid"];
        // Swept levels stay as context, quieter than the ones still holding.
        const holding = level.sweptAt === null;
        context.strokeStyle = rgba(rgb, holding ? 0.6 + 0.4 * share : 0.38 + 0.3 * share);
        context.lineWidth = holding ? 1.25 + 1.5 * share : 1;
        context.beginPath();
        context.moveTo(swingX(level.index), y);
        context.lineTo(swingRight(level), y);
        context.stroke();
      }
      context.lineWidth = 1;

      for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
        const candle = candles[candleIndex];
        const x = xOfCandle(candleIndex);
        // The liquidity map shows the price path above instead of cells and candles; it falls
        // back to the candles only when no price path was returned.
        if (liquidityView && liquidity?.prices.length && !lineStyle) continue;
        const cellsX = x + CANDLE_STRIP_WIDTH + 2;
        const cellsWidth = Math.max(4, columnWidth - CANDLE_STRIP_WIDTH - 5);
        const half = cellsWidth / 2;

        if (!liquidityView && mode === "hybrid" && candle.vahIndex !== null && candle.valIndex !== null) {
          const top = rowTop(candle.vahIndex);
          const bottom = rowTop(candle.valIndex) + rowHeight;
          context.fillStyle = COLORS.valueArea;
          context.fillRect(cellsX, top, cellsWidth, bottom - top);
        }

        for (let index = bottomIndex; index <= topIndex && !liquidityView; index += 1) {
          const row = candle.rows.get(index);
          if (!row) continue;
          const y = rowTop(index);
          const cellHeight = Math.max(1, rowHeight - 1);
          const flags = row.source;

          if (mode === "cluster") {
            const bidShare = candle.maxSide ? row.bid / candle.maxSide : 0;
            const askShare = candle.maxSide ? row.ask / candle.maxSide : 0;
            context.fillStyle = rgba(COLORS.bid, 0.06 + bidShare * 0.62);
            context.fillRect(cellsX, y + 0.5, half - 0.5, cellHeight);
            context.fillStyle = rgba(COLORS.ask, 0.06 + askShare * 0.62);
            context.fillRect(cellsX + half + 0.5, y + 0.5, half - 0.5, cellHeight);
            if (showNumbers && half >= 20) {
              const textY = y + rowHeight / 2;
              context.textBaseline = "middle";
              context.font = `${flags.sell_imbalance ? 700 : 500} ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
              context.textAlign = "right";
              context.fillStyle = flags.sell_imbalance ? COLORS.bidStrong : row.bid === 0 ? COLORS.dimText : COLORS.text;
              context.fillText(formatQuantity(row.bid), cellsX + half - 4, textY, half - 6);
              context.font = `${flags.buy_imbalance ? 700 : 500} ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
              context.textAlign = "left";
              context.fillStyle = flags.buy_imbalance ? COLORS.askStrong : row.ask === 0 ? COLORS.dimText : COLORS.text;
              context.fillText(formatQuantity(row.ask), cellsX + half + 4, textY, half - 6);
            }
          } else {
            const share = candle.maxVolume ? row.volume / candle.maxVolume : 0;
            const barWidth = cellsWidth * share;
            const bidWidth = row.volume ? barWidth * (row.bid / row.volume) : 0;
            const inset = Math.max(1, rowHeight * 0.12);
            const barY = y + inset;
            const barHeight = Math.max(1, rowHeight - 1 - inset * 2);
            context.fillStyle = rgba(COLORS.bid, 0.78);
            context.fillRect(cellsX, barY, bidWidth, barHeight);
            context.fillStyle = rgba(COLORS.ask, 0.78);
            context.fillRect(cellsX + bidWidth, barY, barWidth - bidWidth, barHeight);
            if (showNumbers && cellsWidth >= 44) {
              context.textBaseline = "middle";
              context.font = `500 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
              context.textAlign = "right";
              context.fillStyle = row.delta > 0 ? COLORS.askStrong : row.delta < 0 ? COLORS.bidStrong : COLORS.axisText;
              context.fillText(formatSigned(row.delta), cellsX + cellsWidth - 3, y + rowHeight / 2, cellsWidth * 0.55);
            }
            if (flags.buy_imbalance || flags.sell_imbalance) {
              const size = clamp(rowHeight * 0.32, 2, 5);
              context.fillStyle = flags.buy_imbalance ? COLORS.askStrong : COLORS.bidStrong;
              context.fillRect(cellsX + 2, y + rowHeight / 2 - size / 2, size, size);
            }
          }

          if (flags.buy_stacked || flags.sell_stacked) {
            context.fillStyle = flags.buy_stacked ? COLORS.askStrong : COLORS.bidStrong;
            const markerX = flags.buy_stacked ? cellsX + cellsWidth - 2 : cellsX;
            context.fillRect(markerX, y, 2, rowHeight);
          }
          if (flags.is_poc) {
            context.strokeStyle = COLORS.poc;
            context.lineWidth = 1.25;
            context.strokeRect(cellsX + 0.5, y + 0.5, cellsWidth - 1, Math.max(1, rowHeight - 1));
          }
        }

        // Candle body and wick from exact raw OHLC prices.
        if (candle.open !== null && candle.close !== null && candle.high !== null && candle.low !== null) {
          const up = candle.close >= candle.open;
          // The liquidity map has no cells, so its candles fill the column.
          const bodyWidth = liquidityView ? clamp(Math.round(columnWidth * 0.6), 3, 24) : CANDLE_STRIP_WIDTH - 2;
          const centerX = liquidityView ? x + columnWidth / 2 : x + 2 + CANDLE_STRIP_WIDTH / 2;
          context.strokeStyle = up ? rgba(COLORS.ask, 0.9) : rgba(COLORS.bid, 0.9);
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(Math.round(centerX) + 0.5, yOfPrice(candle.high));
          context.lineTo(Math.round(centerX) + 0.5, yOfPrice(candle.low));
          context.stroke();
          const bodyTop = yOfPrice(Math.max(candle.open, candle.close));
          const bodyBottom = yOfPrice(Math.min(candle.open, candle.close));
          context.fillStyle = up ? rgba(COLORS.ask, 0.9) : rgba(COLORS.bid, 0.9);
          context.fillRect(Math.round(centerX) + 0.5 - bodyWidth / 2, bodyTop, bodyWidth, Math.max(1.5, bodyBottom - bodyTop));
        }

        if (liquidityView) continue;
        context.strokeStyle = COLORS.separator;
        context.lineWidth = 1;
        context.beginPath();
        context.moveTo(Math.round(x + columnWidth) - 0.5, 0);
        context.lineTo(Math.round(x + columnWidth) - 0.5, plotHeight);
        context.stroke();
      }

      if (levels.length) {
        // Standing levels: boxed label at the right edge (latest size, BTC and USD), nudged
        // apart when they would overlap. Ended levels: their peak size and outcome beside the
        // end marker, largest first, skipped where they would overlap.
        const placed: { top: number; bottom: number; left: number; right: number }[] = [];
        const overlaps = (box: (typeof placed)[number]) => placed.some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top);
        context.font = "700 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textBaseline = "middle";
        const standing = levels.filter((level) => level.active).sort((left, right) => levelY(left) - levelY(right));
        for (const level of standing) {
          const text = `${formatQuantity(level.latest)} ${unit} · ${formatUsd(level.latest * (level.row + 0.5) * priceStep)}`;
          const width = context.measureText(text).width + 10;
          const box = { left: plotWidth - width - 4, right: plotWidth - 4, top: levelY(level) - 8, bottom: levelY(level) + 8 };
          const previous = placed[placed.length - 1];
          if (previous && box.top < previous.bottom + 1) {
            const shift = previous.bottom + 1 - box.top;
            if (shift > 12) continue;
            box.top += shift;
            box.bottom += shift;
          }
          if (box.top < 0 || box.bottom > plotHeight) continue;
          placed.push(box);
          context.fillStyle = rgba(LEVEL_RGB[level.side], 0.92);
          context.beginPath();
          context.roundRect(box.left, box.top, width, 16, 3);
          context.fill();
          context.fillStyle = "#0a0e14";
          context.textAlign = "left";
          context.fillText(text, box.left + 5, box.top + 8.5);
        }
        context.font = "600 9px ui-monospace, SFMono-Regular, Menlo, monospace";
        // The marker shows the outcome; the ten largest ended levels also get their peak size.
        for (const level of levels.filter((item) => !item.active && item.outcome).slice(0, 10)) {
          const text = formatQuantity(level.max);
          const width = context.measureText(text).width + 6;
          const x = levelEnd(level) + 6;
          const box = { left: x, right: x + width, top: levelY(level) - 6, bottom: levelY(level) + 6 };
          if (box.right > plotWidth || box.left < 0 || box.top < 0 || box.bottom > plotHeight || overlaps(box)) continue;
          placed.push(box);
          context.fillStyle = "rgba(5, 8, 12, 0.8)";
          context.fillRect(box.left, box.top, width, 12);
          context.fillStyle = rgba(LEVEL_RGB[level.side], 1);
          context.textAlign = "left";
          context.fillText(text, box.left + 3, levelY(level) + 0.5);
        }
      }

      if (swings.length) {
        // Levels still holding: boxed label right of the latest candle (USD and BTC volume of the
        // swing candle), nudged apart when they would overlap, skipped when they cannot fit.
        const placed: { top: number; bottom: number }[] = [];
        context.font = "700 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textBaseline = "middle";
        context.textAlign = "left";
        const holding = swings.filter((level) => level.sweptAt === null).sort((left, right) => yOfPrice(left.price) - yOfPrice(right.price));
        for (const level of holding) {
          const y = yOfPrice(level.price);
          const text = `${formatUsd(level.volume * level.price)} · ${formatQuantity(level.volume)} ${unit}`;
          const width = context.measureText(text).width + 10;
          const box = { top: y - 8, bottom: y + 8 };
          const previous = placed[placed.length - 1];
          if (previous && box.top < previous.bottom + 1) {
            const shift = previous.bottom + 1 - box.top;
            if (shift > 12) continue;
            box.top += shift;
            box.bottom += shift;
          }
          if (box.top < 0 || box.bottom > plotHeight) continue;
          placed.push(box);
          const left = Math.min(swingLabelX, plotWidth - width - 4);
          context.fillStyle = rgba(LEVEL_RGB[level.side === "high" ? "ask" : "bid"], 0.92);
          context.beginPath();
          context.roundRect(left, box.top, width, 16, 3);
          context.fill();
          context.fillStyle = "#0a0e14";
          context.fillText(text, left + 5, box.top + 8.5);
        }
      }

      // Footprint big trades: an outline inside the cell in the aggressor's colour (the larger
      // side when both traded there) with a corner tab; heavier outline = more size. It sits
      // inside the cell edge, so a POC or imbalance outline on the same cell stays visible.
      if (cellOrders.size) {
        const largest = Math.max(...[...cellOrders.values()].map((cell) => cell.buy + cell.sell));
        for (const cell of cellOrders.values()) {
          if (cell.candle < firstCandle || cell.candle >= lastCandle || cell.row < bottomIndex || cell.row > topIndex) continue;
          const cellsX = xOfCandle(cell.candle) + CANDLE_STRIP_WIDTH + 2;
          const cellsWidth = Math.max(4, columnWidth - CANDLE_STRIP_WIDTH - 5);
          const top = rowTop(cell.row);
          const color = cell.buy >= cell.sell ? COLORS.askStrong : COLORS.bidStrong;
          const weight = largest > 0 ? (cell.buy + cell.sell) / largest : 1;
          context.strokeStyle = color;
          context.lineWidth = 1.25 + 1.25 * weight;
          const edge = rowHeight >= 10 ? 2.5 : 0;
          const inset = edge + context.lineWidth / 2;
          context.strokeRect(cellsX + inset, top + inset, cellsWidth - inset * 2, Math.max(1, rowHeight - inset * 2));
          const tab = clamp(rowHeight * 0.5, 4, 8);
          const right = cellsX + cellsWidth - edge;
          context.fillStyle = color;
          context.beginPath();
          context.moveTo(right - tab, top + edge);
          context.lineTo(right, top + edge);
          context.lineTo(right, top + edge + tab);
          context.closePath();
          context.fill();
        }
        context.lineWidth = 1;
      }

      // Large aggressive orders: bubble at the order's VWAP, area proportional to size.
      for (const order of bigOrders) {
        const x = xOfTime(Date.parse(order.event_time));
        if (x < -30 || x > plotWidth + 30) continue;
        const y = yOfPrice(Number(order.vwap));
        if (y < -30 || y > plotHeight + 30) continue;
        const quantity = Number(order.quantity);
        const radius = bubbleRadius(quantity);
        const buy = order.aggressor_side === "BUY";
        context.beginPath();
        context.arc(x, y, radius, 0, Math.PI * 2);
        context.fillStyle = buy ? "rgba(22, 199, 132, 0.35)" : "rgba(239, 68, 88, 0.35)";
        context.fill();
        context.lineWidth = 1.5;
        context.strokeStyle = buy ? COLORS.askStrong : COLORS.bidStrong;
        context.stroke();
        if (radius >= 13) {
          context.fillStyle = "#ffffff";
          context.font = "700 9px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(formatQuantity(quantity), x, y, radius * 2 - 2);
        }
      }
      context.lineWidth = 1;

      // ---- Session VWAP and bands, naked POCs ---------------------------------------
      if (vwapOn) {
        const bands: [number, string, number[], number][] = [
          [2, "rgba(192, 132, 252, 0.3)", [2, 4], 1], [-2, "rgba(192, 132, 252, 0.3)", [2, 4], 1],
          [1, "rgba(192, 132, 252, 0.5)", [5, 4], 1], [-1, "rgba(192, 132, 252, 0.5)", [5, 4], 1],
          [0, "rgba(200, 145, 255, 0.95)", [], 1.75],
        ];
        for (const [sigmas, color, dash, lineWidth] of bands) {
          context.strokeStyle = color;
          context.lineWidth = lineWidth;
          context.setLineDash(dash);
          context.beginPath();
          let previousSession: string | null | undefined;
          for (let index = Math.max(0, firstCandle - 1); index < Math.min(count, lastCandle + 1); index += 1) {
            const candle = candles[index];
            if (!candle.bar.vwap) {
              previousSession = undefined;
              continue;
            }
            const x = xOfCandle(index) + columnWidth;
            const y = yOfPrice(Number(candle.bar.vwap) + sigmas * Number(candle.bar.vwap_sd ?? 0));
            // A new session starts a new line (the VWAP resets).
            if (previousSession !== candle.sessionStart) context.moveTo(xOfCandle(index), y);
            context.lineTo(x, y);
            previousSession = candle.sessionStart;
          }
          context.stroke();
        }
        context.setLineDash([]);
        context.lineWidth = 1;
      }
      for (const level of naked) {
        const y = Math.round(yOfPrice(level.price + priceStep / 2)) + 0.5;
        const left = Math.max(0, xOfTime(level.from));
        if (y < 0 || y > plotHeight || left >= plotWidth) continue;
        context.strokeStyle = "rgba(245, 197, 66, 0.75)";
        context.setLineDash([6, 4]);
        context.beginPath();
        context.moveTo(left, y);
        context.lineTo(plotWidth, y);
        context.stroke();
        context.setLineDash([]);
        context.font = "600 9px Inter, system-ui, sans-serif";
        const text = `nPOC ${level.label}`;
        const textWidth = context.measureText(text).width + 8;
        context.fillStyle = "rgba(40, 32, 8, 0.92)";
        context.fillRect(plotWidth - textWidth - 4, y - 7, textWidth, 13);
        context.fillStyle = COLORS.poc;
        context.textAlign = "right";
        context.textBaseline = "middle";
        context.fillText(text, plotWidth - 8, y);
      }
      const referencePrice = new Intl.NumberFormat("en-US", { minimumFractionDigits: priceStep < 1 ? 2 : 0, maximumFractionDigits: priceStep < 1 ? 2 : 0 });
      for (const level of dataRef.current.referenceLevels) {
        const y = Math.round(yOfPrice(level.price)) + 0.5;
        const left = Math.max(0, xOfTime(level.from));
        if (y < 0 || y > plotHeight || left >= plotWidth) continue;
        const poc = level.tone === "poc";
        context.strokeStyle = poc ? "rgba(245, 197, 66, 0.9)" : "rgba(148, 163, 184, 0.75)";
        context.lineWidth = poc ? 1.25 : 1;
        context.setLineDash(poc ? [10, 3, 2, 3] : [3, 3]);
        context.beginPath();
        context.moveTo(left, y);
        context.lineTo(plotWidth, y);
        context.stroke();
        context.setLineDash([]);
        context.lineWidth = 1;
        context.font = "600 9px Inter, system-ui, sans-serif";
        // Labelled with the row's price (its lower bound), as the profiles report it.
        const text = `${level.label} ${referencePrice.format(level.price - priceStep / 2)}`;
        const textWidth = context.measureText(text).width + 8;
        context.fillStyle = poc ? "rgba(40, 32, 8, 0.92)" : "rgba(15, 23, 42, 0.92)";
        context.fillRect(plotWidth - textWidth - 4, y - 7, textWidth, 13);
        context.fillStyle = poc ? COLORS.poc : "#cbd5e1";
        context.textAlign = "right";
        context.textBaseline = "middle";
        context.fillText(text, plotWidth - 8, y);
      }

      // ---- Order-flow signals -------------------------------------------------
      // Markers sit outside the candle (bullish below its low, bearish above its high) so they
      // never cover footprint numbers; the exact row is outlined inside the candle, and level
      // signals extend a dashed line right until price trades back through the level.
      const intervalMs = barSeconds * 1000;
      const candleOf = (signal: OrderFlowSignal) => Math.round((Date.parse(signal.time) - firstTime) / intervalMs);
      const levelSignals = marks.filter((signal) => LEVEL_KINDS.includes(signal.kind)).slice(0, MAX_LEVEL_LINES);
      const boxes: typeof markerBoxesRef.current = [];
      const emphasis = (signal: OrderFlowSignal) => (!selected ? 1 : signalKey(signal) === selected ? 1 : 0.3);
      // Absorption rings: area proportional to the absorbed aggressive volume, relative to the
      // largest absorption loaded, so the biggest one is the biggest ring.
      const absorbed = (signal: OrderFlowSignal) => (signal.kind === "absorption" ? Number(signal.evidence.row_aggressive_volume) || 0 : 0);
      const maxAbsorbed = marks.reduce((largest, signal) => Math.max(largest, absorbed(signal)), 0);
      const ringLimit = clamp(columnWidth * 0.5, 10, 38);
      const ringRadius = (quantity: number) => (maxAbsorbed > 0 ? clamp(Math.sqrt(quantity / maxAbsorbed) * ringLimit, 6, ringLimit) : 0);
      // Signal prices are row starts at the display row size; a row spans [price, price + step).
      const rowCenter = (price: number) => yOfPrice(price + priceStep / 2);

      for (const signal of levelSignals) {
        const index = candleOf(signal);
        if (index < 0 || index >= count) continue;
        const level = Number(signal.price);
        let endIndex = count;
        for (let later = index + 1; later < count; later += 1) {
          const candle = candles[later];
          if (candle.low !== null && candle.high !== null && candle.low <= level && level <= candle.high) {
            endIndex = later;
            break;
          }
        }
        const fromX = xOfCandle(index) + columnWidth;
        const toX = endIndex === count ? plotWidth : xOfCandle(endIndex) + columnWidth / 2;
        if (toX < 0 || fromX > plotWidth) continue;
        const y = Math.round(rowCenter(level)) + 0.5;
        context.globalAlpha = 0.85 * emphasis(signal);
        context.strokeStyle = SIGNAL_COLORS[signal.direction];
        context.lineWidth = signalKey(signal) === selected ? 2 : 1.25;
        context.setLineDash([6, 4]);
        context.beginPath();
        context.moveTo(fromX, y);
        context.lineTo(toX, y);
        context.stroke();
        context.setLineDash([]);
        if (endIndex === count) {
          // Untested level: tag it at the right edge of the plot.
          const tag = `${SIGNAL_LABELS[signal.kind].letter} ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(level)}`;
          context.font = "700 9px Inter, system-ui, sans-serif";
          const tagWidth = context.measureText(tag).width + 10;
          context.fillStyle = SIGNAL_COLORS[signal.direction];
          context.beginPath();
          context.roundRect(plotWidth - tagWidth - 4, y - 7, tagWidth, 14, 3);
          context.fill();
          context.fillStyle = "#ffffff";
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(tag, plotWidth - tagWidth / 2 - 4, y + 0.5);
        }
        context.globalAlpha = 1;
      }

      const stacks = new Map<string, number>();
      for (const signal of marks) {
        const index = candleOf(signal);
        if (index < firstCandle - 1 || index > lastCandle) continue;
        const candle = candles[index];
        if (!candle || candle.low === null || candle.high === null) continue;
        const bullish = signal.direction === "bullish";
        const centerX = xOfCandle(index) + columnWidth / 2;
        const cellsX = xOfCandle(index) + CANDLE_STRIP_WIDTH + 2;
        const cellsWidth = Math.max(4, columnWidth - CANDLE_STRIP_WIDTH - 5);
        const alpha = emphasis(signal) * (signal.provisional ? 0.7 : 1);
        const isSelected = signalKey(signal) === selected;

        // Where in the candle: outline the level row or the zone's rows.
        const low = Number(signal.zone_low ?? signal.price);
        const high = Number(signal.zone_high ?? signal.price);
        const zoneTop = rowTop(Math.floor(Math.max(low, high) / priceStep + 1e-9));
        const zoneBottom = rowTop(Math.floor(Math.min(low, high) / priceStep + 1e-9)) + rowHeight;
        context.globalAlpha = alpha;
        context.strokeStyle = SIGNAL_COLORS[signal.direction];
        context.lineWidth = isSelected ? 2.5 : 1.75;
        context.strokeRect(cellsX - 1, zoneTop, cellsWidth + 2, Math.max(rowHeight, zoneBottom - zoneTop));
        const quantity = absorbed(signal);
        if (quantity > 0) {
          // A ring (faint fill) keeps the numbers under it readable.
          const radius = ringRadius(quantity);
          const ringY = rowCenter(Number(signal.price));
          const ringX = liquidityView ? centerX : cellsX + cellsWidth / 2;
          context.beginPath();
          context.arc(ringX, ringY, radius, 0, Math.PI * 2);
          context.fillStyle = signal.direction === "bullish" ? "rgba(20, 168, 110, 0.12)" : "rgba(224, 67, 90, 0.12)";
          context.fill();
          context.lineWidth = isSelected ? 2.5 : 2;
          context.stroke();
        }

        // Marker: arrow-shaped pill outside the candle, stacked when several share a side.
        const stackKey = `${index}|${signal.direction}`;
        const depth = stacks.get(stackKey) ?? 0;
        stacks.set(stackKey, depth + 1);
        const name = SIGNAL_LABELS[signal.kind];
        const size = quantity > 0 ? ` ${formatQuantity(quantity)}` : "";
        const text = `${bullish ? "▲" : "▼"} ${columnWidth >= 92 ? name.name : name.letter}${columnWidth >= 44 ? size : ""}`;
        context.font = "700 10px Inter, system-ui, sans-serif";
        const pillWidth = Math.min(Math.max(26, context.measureText(text).width + 12), Math.max(26, columnWidth - 4));
        const pillHeight = 18;
        const anchor = bullish ? yOfPrice(candle.low) + rowHeight / 2 : yOfPrice(candle.high) - rowHeight / 2;
        const top = bullish ? anchor + 8 + depth * (pillHeight + 4) : anchor - 8 - pillHeight - depth * (pillHeight + 4);
        const left = centerX - pillWidth / 2;
        if (top > plotHeight + 4 || top + pillHeight < -4) {
          context.globalAlpha = 1;
          continue;
        }
        // Dark halo separates the marker from the heatmap and cells behind it.
        context.fillStyle = "rgba(5, 8, 12, 0.85)";
        context.beginPath();
        context.roundRect(left - 2, top - 2, pillWidth + 4, pillHeight + 4, 6);
        context.fill();
        context.fillStyle = SIGNAL_COLORS[signal.direction];
        context.beginPath();
        context.roundRect(left, top, pillWidth, pillHeight, 4);
        context.fill();
        // Notch pointing at the candle.
        context.beginPath();
        if (bullish) {
          context.moveTo(centerX - 5, top);
          context.lineTo(centerX, top - 6);
          context.lineTo(centerX + 5, top);
        } else {
          context.moveTo(centerX - 5, top + pillHeight);
          context.lineTo(centerX, top + pillHeight + 6);
          context.lineTo(centerX + 5, top + pillHeight);
        }
        context.closePath();
        context.fill();
        if (signal.mtf?.flow_agreement === "with" || signal.provisional || isSelected) {
          context.strokeStyle = isSelected ? COLORS.poc : "#ffffff";
          context.lineWidth = isSelected ? 2 : 1.25;
          if (signal.provisional) context.setLineDash([3, 2]);
          context.beginPath();
          context.roundRect(left, top, pillWidth, pillHeight, 4);
          context.stroke();
          context.setLineDash([]);
        }
        context.fillStyle = "#ffffff";
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(text, centerX, top + pillHeight / 2 + 0.5, pillWidth - 6);
        context.globalAlpha = 1;
        boxes.push({ left, top, right: left + pillWidth, bottom: top + pillHeight, signal });
      }
      markerBoxesRef.current = boxes;
      context.lineWidth = 1;

      // Off-screen signals: a chip at each plot edge so they are never silently out of view.
      const chips: typeof edgeChipsRef.current = [];
      const before = marks.filter((signal) => candleOf(signal) < firstCandle);
      const after = marks.filter((signal) => candleOf(signal) >= lastCandle);
      for (const [side, list] of [["left", before], ["right", after]] as const) {
        if (!list.length) continue;
        const nearest = list.reduce((best, signal) =>
          side === "left" ? (candleOf(signal) > candleOf(best) ? signal : best) : candleOf(signal) < candleOf(best) ? signal : best,
        );
        const bullish = list.filter((signal) => signal.direction === "bullish").length;
        const text = side === "left" ? `◀ ${list.length} signal${list.length > 1 ? "s" : ""}` : `${list.length} signal${list.length > 1 ? "s" : ""} ▶`;
        context.font = "700 10px Inter, system-ui, sans-serif";
        const chipWidth = context.measureText(text).width + 34;
        const chipX = side === "left" ? 8 : plotWidth - chipWidth - 8;
        const chipY = plotHeight - 26;
        context.fillStyle = "rgba(15, 23, 34, 0.95)";
        context.strokeStyle = "#3a4d66";
        context.lineWidth = 1;
        context.beginPath();
        context.roundRect(chipX, chipY, chipWidth, 20, 10);
        context.fill();
        context.stroke();
        context.fillStyle = "#e2e8f0";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillText(text, chipX + 10, chipY + 10.5);
        // Colour dots: which directions are among the hidden signals.
        if (bullish) {
          context.fillStyle = SIGNAL_COLORS.bullish;
          context.fillRect(chipX + chipWidth - 20, chipY + 7, 5, 6);
        }
        if (bullish < list.length) {
          context.fillStyle = SIGNAL_COLORS.bearish;
          context.fillRect(chipX + chipWidth - 13, chipY + 7, 5, 6);
        }
        chips.push({ left: chipX, top: chipY, right: chipX + chipWidth, bottom: chipY + 20, signal: nearest });
      }
      edgeChipsRef.current = chips;

      // Price alerts: amber lines (TradingView-style) at each armed level.
      context.setLineDash([2, 3]);
      context.strokeStyle = "rgba(245, 185, 66, 0.85)";
      context.lineWidth = 1;
      for (const level of alerts) {
        const y = Math.round(yOfPrice(level)) + 0.5;
        if (y < 0 || y > plotHeight) continue;
        context.beginPath();
        context.moveTo(0, y);
        context.lineTo(plotWidth, y);
        context.stroke();
      }
      context.setLineDash([]);

      // Liquidations: outlined diamonds at their fill price, area proportional to value.
      const liquidationMarks: typeof liquidationMarksRef.current = [];
      const { liquidations: liquidationData, showLiquidations: liquidationsOn } = dataRef.current;
      if (liquidationsOn && liquidationData) {
        const from = firstTime + firstCandle * barSeconds * 1000;
        const to = firstTime + lastCandle * barSeconds * 1000;
        context.lineWidth = 1.2;
        context.strokeStyle = "rgba(255, 255, 255, 0.85)";
        for (const order of liquidationData.orders) {
          if (order.time < from || order.time >= to) continue;
          const x = xOfTime(order.time);
          const y = yOfPrice(order.price);
          if (y < -12 || y > plotHeight + 12) continue;
          const radius = liquidationRadius(order.price * order.quantity);
          context.fillStyle = order.side === "SELL" ? LIQUIDATION_COLORS.long : LIQUIDATION_COLORS.short;
          context.beginPath();
          context.moveTo(x, y - radius);
          context.lineTo(x + radius, y);
          context.lineTo(x, y + radius);
          context.lineTo(x - radius, y);
          context.closePath();
          context.fill();
          context.stroke();
          liquidationMarks.push({ x, y, radius, order });
        }
        context.lineWidth = 1;
      }
      liquidationMarksRef.current = liquidationMarks;

      // Pulled walls: a crossed hollow square at the middle of the wall's row, sized by its value.
      const pulledWallMarks: typeof pulledWallMarksRef.current = [];
      const { pulledWalls: pulledData, showPulledWalls: pulledOn } = dataRef.current;
      if (pulledOn && pulledData) {
        const from = firstTime + firstCandle * barSeconds * 1000;
        const to = firstTime + lastCandle * barSeconds * 1000;
        for (const wall of pulledData.walls) {
          if (wall.time < from || wall.time >= to) continue;
          const x = xOfTime(wall.time);
          const y = yOfPrice(wall.rowPrice + wall.rowSize / 2);
          if (y < -12 || y > plotHeight + 12) continue;
          const half = pulledWallHalf(wall.sizeBefore * wall.rowPrice);
          const path = () => {
            context.beginPath();
            context.rect(x - half, y - half, half * 2, half * 2);
            context.moveTo(x - half, y - half);
            context.lineTo(x + half, y + half);
            context.moveTo(x + half, y - half);
            context.lineTo(x - half, y + half);
          };
          // A dark ring first, so the mark reads over bright heatmap cells.
          context.lineWidth = 3.5;
          context.strokeStyle = "rgba(0, 0, 0, 0.6)";
          path();
          context.stroke();
          context.lineWidth = 1.5;
          context.strokeStyle = PULLED_WALL_COLORS[wall.side];
          path();
          context.stroke();
          pulledWallMarks.push({ x, y, half, wall });
        }
        context.lineWidth = 1;
      }
      pulledWallMarksRef.current = pulledWallMarks;

      // User drawings, with handles and a measure label on the selected one (or the one being drawn).
      let measureLabel: { text: string; x: number; y: number } | null = null;
      const profilePrice = new Intl.NumberFormat("en-US", { minimumFractionDigits: priceStep < 1 ? 2 : 0, maximumFractionDigits: priceStep < 1 ? 2 : 0 });
      for (const drawing of shownDrawings) {
        const active = drawing.id === activeDrawing;
        const [a, b] = drawing.points;
        context.strokeStyle = DRAWING_COLOR;
        context.lineWidth = active ? 2 : 1.5;
        context.beginPath();
        if (drawing.kind === "profile") {
          // Dashed time edges, then the span's volume per row growing from the left edge.
          const [from, to] = profileSpan(drawing.points);
          const left = xOfTime(from);
          const right = xOfTime(to);
          context.setLineDash([4, 3]);
          for (const x of [left, right]) {
            context.moveTo(Math.round(x) + 0.5, 0);
            context.lineTo(Math.round(x) + 0.5, plotHeight);
          }
          context.stroke();
          context.setLineDash([]);
          const state = dataRef.current.rangeProfiles?.get(drawing.id);
          let text = state?.status === "error" ? `Range profile: ${state.message}` : "Range profile: loading…";
          if (state?.status === "ready") {
            const { profile } = state;
            const most = profile.rows.reduce((max, row) => Math.max(max, row.volume), 0);
            const span = Math.max(0, right - left) * 0.85;
            for (const row of profile.rows) {
              const top = yOfPrice(row.price + profile.rowSize);
              const bottom = yOfPrice(row.price);
              if (bottom < 0 || top > plotHeight || most <= 0) continue;
              const inArea = profile.val !== null && profile.vah !== null && row.price >= profile.val && row.price <= profile.vah;
              context.fillStyle = inArea ? "rgba(34, 211, 238, 0.42)" : "rgba(34, 211, 238, 0.16)";
              const gap = bottom - top > 4 ? 1 : 0;
              context.fillRect(left, top + gap, (row.volume / most) * span, Math.max(1, bottom - top - gap));
            }
            if (profile.poc !== null) {
              const y = Math.round(yOfPrice(profile.poc + profile.rowSize / 2)) + 0.5;
              context.strokeStyle = COLORS.poc;
              context.lineWidth = 1.5;
              context.beginPath();
              context.moveTo(left, y);
              context.lineTo(right, y);
              context.stroke();
            }
            text = profileSummary(profile, dataRef.current.asset, (value) => profilePrice.format(value), formatQuantity);
          }
          // The summary over the span when it fits; the selected one's beside its handle always.
          context.font = "600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
          if (context.measureText(text).width + 10 <= right - left) {
            context.fillStyle = "#bdf4ff";
            context.textAlign = "left";
            context.textBaseline = "top";
            context.fillText(text, left + 5, 6);
          } else if (active) measureLabel = { text, x: xOfTime(b.time), y: yOfPrice(b.price) };
          if (active) {
            context.strokeStyle = DRAWING_COLOR;
            for (const handle of drawingHandles(drawing, mapRef.current)) {
              context.fillStyle = COLORS.background;
              context.fillRect(handle.x - 3.5, handle.y - 3.5, 7, 7);
              context.lineWidth = 1.5;
              context.strokeRect(handle.x - 3.5, handle.y - 3.5, 7, 7);
            }
          }
          continue;
        }
        if (drawing.kind === "hline") {
          const y = Math.round(yOfPrice(a.price)) + 0.5;
          context.moveTo(0, y);
          context.lineTo(plotWidth, y);
          context.stroke();
          continue;
        }
        const ax = xOfTime(a.time);
        const ay = yOfPrice(a.price);
        const bx = xOfTime(b.time);
        const by = yOfPrice(b.price);
        if (drawing.kind === "trend") {
          context.moveTo(ax, ay);
          context.lineTo(bx, by);
          context.stroke();
          if (active) measureLabel = { text: measureText(a, b, barSeconds * 1000), x: bx, y: by };
        } else {
          context.fillStyle = "rgba(34, 211, 238, 0.08)";
          context.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
          context.strokeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
          if (active) {
            const low = Math.min(a.price, b.price);
            const high = Math.max(a.price, b.price);
            measureLabel = { text: measureText({ time: Math.min(a.time, b.time), price: low }, { time: Math.max(a.time, b.time), price: high }, barSeconds * 1000, false), x: Math.max(ax, bx), y: Math.max(ay, by) };
          }
        }
        if (active) {
          for (const handle of drawingHandles(drawing, mapRef.current)) {
            context.fillStyle = COLORS.background;
            context.fillRect(handle.x - 3.5, handle.y - 3.5, 7, 7);
            context.lineWidth = 1.5;
            context.strokeRect(handle.x - 3.5, handle.y - 3.5, 7, 7);
          }
        }
      }
      if (measureLabel) {
        context.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
        const labelWidth = context.measureText(measureLabel.text).width + 14;
        const labelX = clamp(measureLabel.x + 10, 4, plotWidth - labelWidth - 4);
        const labelY = clamp(measureLabel.y + 10, 4, plotHeight - 24);
        context.fillStyle = "rgba(8, 40, 48, 0.94)";
        context.fillRect(labelX, labelY, labelWidth, 20);
        context.strokeStyle = DRAWING_COLOR;
        context.lineWidth = 1;
        context.strokeRect(labelX + 0.5, labelY + 0.5, labelWidth - 1, 19);
        context.fillStyle = "#e6fbff";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillText(measureLabel.text, labelX + 7, labelY + 10.5);
      }

      if (last !== null) {
        const y = Math.round(yOfPrice(last)) + 0.5;
        context.setLineDash([4, 4]);
        context.strokeStyle = "rgba(226, 232, 240, 0.45)";
        context.beginPath();
        context.moveTo(0, y);
        context.lineTo(plotWidth, y);
        context.stroke();
        context.setLineDash([]);
      }
      context.restore();

      // ---- Live book strip ------------------------------------------------------
      const bookX = plotWidth;
      if (bookWidth > 0) {
      context.fillStyle = "#0b1119";
      context.fillRect(bookX, 0, bookWidth, plotHeight);
      if (liveBook) {
        const rows = bookRows(liveBook, priceStep);
        const quantities = [...rows.values()].map((row) => Math.max(row.bid, row.ask));
        const wall = wallThreshold(quantities);
        let visibleMax = 0;
        for (let index = bottomIndex; index <= topIndex; index += 1) {
          const row = rows.get(index);
          if (row) visibleMax = Math.max(visibleMax, row.bid, row.ask);
        }
        context.save();
        context.beginPath();
        context.rect(bookX, 0, bookWidth, plotHeight);
        context.clip();
        for (let index = bottomIndex; index <= topIndex; index += 1) {
          const row = rows.get(index);
          if (!row || !visibleMax) continue;
          const y = rowTop(index);
          const barHeight = Math.max(1, rowHeight - 2);
          // Bids grow from the left edge and asks from the right, so a row holding both
          // (the touch, at coarse row sizes) shows two separate bars and labels.
          const both = row.bid > 0 && row.ask > 0;
          const drawSide = (quantity: number, side: "bid" | "ask") => {
            if (!quantity) return;
            const inner = bookWidth - 8;
            const length = Math.max(2, (both ? inner / 2 : inner) * (quantity / visibleMax));
            const barX = side === "bid" ? bookX + 4 : bookX + 4 + inner - length;
            context.fillStyle = side === "bid" ? "rgba(56, 132, 255, 0.75)" : "rgba(255, 150, 60, 0.75)";
            context.fillRect(barX, y + 1, length, barHeight);
            if (quantity >= wall) {
              context.strokeStyle = "#ffffff";
              context.lineWidth = 1.25;
              context.strokeRect(barX - 0.5, y + 0.5, length + 1, Math.max(1, rowHeight - 1));
            }
            if (showNumbers) {
              context.font = `${quantity >= wall ? 700 : 500} ${Math.min(fontSize, 10)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
              context.textBaseline = "middle";
              context.fillStyle = "#f1f5f9";
              context.textAlign = side === "bid" ? "left" : "right";
              const textX = side === "bid" ? bookX + 6 : bookX + bookWidth - 6;
              context.fillText(formatQuantity(quantity), textX, y + rowHeight / 2, both ? inner / 2 - 2 : inner - 4);
            }
          };
          drawSide(row.bid, "bid");
          drawSide(row.ask, "ask");
        }
        context.restore();
      }
      context.fillStyle = COLORS.axisText;
      context.font = "9px Inter, system-ui, sans-serif";
      context.textAlign = "left";
      context.textBaseline = "top";
      context.fillText(liveBook ? "LIVE BOOK" : "BOOK …", bookX + 5, 4);
      context.strokeStyle = COLORS.separator;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(bookX + 0.5, 0);
      context.lineTo(bookX + 0.5, plotHeight);
      context.stroke();
      }

      // ---- Session volume profile -----------------------------------------
      const profileX = plotWidth + bookWidth;
      if (profileWidth > 0) {
      context.fillStyle = COLORS.profileBackground;
      context.fillRect(profileX, 0, profileWidth, plotHeight);
      if (sessionProfile && sessionProfile.maxVolume > 0) {
        context.save();
        context.beginPath();
        context.rect(profileX, 0, profileWidth, plotHeight);
        context.clip();
        for (let index = bottomIndex; index <= topIndex; index += 1) {
          const row = sessionProfile.rows.get(index);
          if (!row) continue;
          const y = rowTop(index);
          const inValueArea =
            sessionProfile.vahIndex !== null && sessionProfile.valIndex !== null && index <= sessionProfile.vahIndex && index >= sessionProfile.valIndex;
          const alpha = inValueArea ? 0.75 : 0.35;
          const full = (profileWidth - 10) * (row.volume / sessionProfile.maxVolume);
          const bidWidth = row.volume ? full * (row.bid / row.volume) : 0;
          const barHeight = Math.max(1, rowHeight - 2);
          context.fillStyle = rgba(COLORS.bid, alpha);
          context.fillRect(profileX + 4, y + 1, bidWidth, barHeight);
          context.fillStyle = rgba(COLORS.ask, alpha);
          context.fillRect(profileX + 4 + bidWidth, y + 1, full - bidWidth, barHeight);
          if (index === sessionProfile.pocIndex) {
            context.strokeStyle = COLORS.poc;
            context.lineWidth = 1.25;
            context.strokeRect(profileX + 3.5, y + 0.5, profileWidth - 8, Math.max(1, rowHeight - 1));
          }
        }
        for (const [index, label] of [
          [sessionProfile.vahIndex, "VAH"],
          [sessionProfile.valIndex, "VAL"],
        ] as const) {
          if (index === null) continue;
          const y = label === "VAH" ? rowTop(index) : rowTop(index) + rowHeight;
          context.strokeStyle = "rgba(245, 197, 66, 0.55)";
          context.setLineDash([3, 3]);
          context.beginPath();
          context.moveTo(profileX, Math.round(y) + 0.5);
          context.lineTo(profileX + profileWidth, Math.round(y) + 0.5);
          context.stroke();
          context.setLineDash([]);
          context.fillStyle = COLORS.poc;
          context.font = "9px ui-monospace, monospace";
          context.textAlign = "right";
          context.textBaseline = label === "VAH" ? "bottom" : "top";
          context.fillText(label, profileX + profileWidth - 4, y + (label === "VAH" ? -1 : 1));
        }
        context.restore();
      }
      context.fillStyle = COLORS.axisText;
      context.font = "9px Inter, system-ui, sans-serif";
      context.textAlign = "left";
      context.textBaseline = "top";
      context.fillText("SESSION PROFILE · UTC", profileX + 5, 4);
      context.strokeStyle = COLORS.separator;
      context.beginPath();
      context.moveTo(profileX + 0.5, 0);
      context.lineTo(profileX + 0.5, height);
      context.stroke();
      }

      // ---- Price axis ---------------------------------------------------------
      const axisX = plotWidth + bookWidth + profileWidth;
      // The last-price line continues through the live book and session profile to its axis label.
      if (last !== null && axisX > plotWidth) {
        const y = Math.round(yOfPrice(last)) + 0.5;
        if (y >= 0 && y <= plotHeight) {
          context.setLineDash([4, 4]);
          context.strokeStyle = "rgba(226, 232, 240, 0.45)";
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(plotWidth, y);
          context.lineTo(axisX + 2, y);
          context.stroke();
          context.setLineDash([]);
        }
      }
      const decimals = priceStep < 1 ? 2 : 0;
      const priceFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
      const labelEvery = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500].find((value) => value * rowHeight >= 15) ?? 1000;
      context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textAlign = "right";
      context.textBaseline = "middle";
      context.fillStyle = COLORS.axisText;
      for (let index = bottomIndex; index <= topIndex; index += 1) {
        if (index % labelEvery !== 0) continue;
        context.fillText(priceFormat.format(index * priceStep), width - 6, rowTop(index) + rowHeight / 2);
      }
      if (last !== null) {
        const y = clamp(yOfPrice(last), 8, plotHeight - 8);
        const latest = candles[candles.length - 1];
        const up = latest?.open === null || latest?.close === null || (latest?.close ?? 0) >= (latest?.open ?? 0);
        context.fillStyle = up ? "#12a56d" : "#d63c4f";
        context.fillRect(axisX + 2, y - 8, PRICE_AXIS_WIDTH - 4, 16);
        context.fillStyle = "#ffffff";
        context.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        // Always one decimal at least, so the label does not change width as the price ticks.
        context.fillText(new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 }).format(last), width - 6, y);
      }
      const latestVwap = vwapOn ? [...candles].reverse().find((candle) => candle.bar.vwap)?.bar.vwap : null;
      if (latestVwap) {
        const y = yOfPrice(Number(latestVwap));
        if (y >= 0 && y <= plotHeight) {
          context.fillStyle = "#8b5cf6";
          context.fillRect(axisX + 2, y - 7, PRICE_AXIS_WIDTH - 4, 14);
          context.fillStyle = "#ffffff";
          context.font = "600 9px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.textAlign = "right";
          context.textBaseline = "middle";
          context.fillText(`VWAP ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(Number(latestVwap))}`, width - 6, y);
        }
      }
      for (const level of alerts) {
        const y = yOfPrice(level);
        if (y < 0 || y > plotHeight) continue;
        context.fillStyle = "#f5b942";
        context.fillRect(axisX + 2, y - 7, PRICE_AXIS_WIDTH - 4, 14);
        context.fillStyle = "#1a1405";
        context.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.fillText(`⏰ ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(level)}`, width - 6, y);
      }
      for (const drawing of shownDrawings) {
        if (drawing.kind !== "hline") continue;
        const level = drawing.points[0].price;
        const y = yOfPrice(level);
        if (y < 0 || y > plotHeight) continue;
        context.fillStyle = DRAWING_COLOR;
        context.fillRect(axisX + 2, y - 7, PRICE_AXIS_WIDTH - 4, 14);
        context.fillStyle = "#04232a";
        context.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textAlign = "right";
        context.textBaseline = "middle";
        context.fillText(new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 }).format(level), width - 6, y);
      }

      // ---- Time axis (directly under the price plot) --------------------------
      const timeY = plotHeight;
      const timeFormat = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", hour12: false });
      const dateFormat = new Intl.DateTimeFormat([], { day: "2-digit", month: "short" });
      context.fillStyle = COLORS.background;
      context.fillRect(0, timeY, width, height - timeY);
      context.strokeStyle = COLORS.separator;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(0, timeY + 0.5);
      context.lineTo(width, timeY + 0.5);
      context.moveTo(0, timeY + TIME_AXIS_HEIGHT + 0.5);
      context.lineTo(width, timeY + TIME_AXIS_HEIGHT + 0.5);
      context.stroke();
      // One label every `labelEvery` candles, at least ~70 px apart, aligned to round times.
      const timeLabelEvery = Math.max(1, Math.ceil(70 / columnWidth));
      context.save();
      context.beginPath();
      context.rect(0, timeY, plotWidth, TIME_AXIS_HEIGHT);
      context.clip();
      context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textAlign = "center";
      context.textBaseline = "middle";
      for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
        const candle = candles[candleIndex];
        const slot = Math.floor(candle.time.getTime() / (barSeconds * 1000));
        if (slot % timeLabelEvery !== 0) continue;
        const centerX = xOfCandle(candleIndex) + columnWidth / 2;
        const previous = candles[candleIndex - timeLabelEvery];
        const newDay = !previous || previous.time.getDate() !== candle.time.getDate();
        context.fillStyle = newDay ? COLORS.text : COLORS.axisText;
        context.fillText(newDay ? `${dateFormat.format(candle.time)} ${timeFormat.format(candle.time)}` : timeFormat.format(candle.time), centerX, timeY + TIME_AXIS_HEIGHT / 2);
        context.strokeStyle = COLORS.separator;
        context.beginPath();
        context.moveTo(Math.round(centerX) + 0.5, timeY);
        context.lineTo(Math.round(centerX) + 0.5, timeY + 3);
        context.stroke();
      }
      context.restore();

      // The candle under the pointer (anywhere over the candles' column), else the latest one.
      const pointerNow = pointerRef.current;
      const hoverIndex = pointerNow && pointerNow.x < plotWidth ? Math.floor(count - (plotWidth + viewport.offsetX - pointerNow.x) / columnWidth) : -1;
      const latestIndex = (() => {
        for (let index = count - 1; index >= 0; index -= 1) if (candles[index].close !== null) return index;
        return count - 1;
      })();
      const focusIndex = hoverIndex >= 0 && hoverIndex < count ? hoverIndex : latestIndex;
      const signedColor = (value: number) => (value > 0 ? COLORS.askStrong : value < 0 ? COLORS.bidStrong : COLORS.axisText);

      // ---- Indicator panes ------------------------------------------------------
      // Book depth: resting bids (up, blue) and asks (down, orange) within DEPTH_BAND of the
      // traded price, per heatmap slice; the slice under the pointer (else the latest) is read out.
      const drawDepthPane = (top: number) => {
        const zero = top + PANE_HEIGHT / 2;
        const from = firstTime + firstCandle * barSeconds * 1000;
        const to = firstTime + lastCandle * barSeconds * 1000;
        const visible = depth.filter((point) => point.time >= from && point.time < to);
        const sliceWidth = heatmapData ? columnWidth / heatmapData.slicesPerCandle : columnWidth;
        const limit = visible.reduce((largest, point) => Math.max(largest, point.bid, point.ask), 0) || 1;
        const scale = (PANE_HEIGHT / 2 - 5) / limit;
        context.save();
        context.beginPath();
        context.rect(0, top + 1, plotWidth, PANE_HEIGHT - 1);
        context.clip();
        context.strokeStyle = "rgba(148, 163, 184, 0.22)";
        context.beginPath();
        context.moveTo(0, Math.round(zero) + 0.5);
        context.lineTo(plotWidth, Math.round(zero) + 0.5);
        context.stroke();
        const barWidth = Math.max(1, sliceWidth - (sliceWidth > 4 ? 1 : 0));
        for (const point of visible) {
          const x = xOfTime(point.time);
          context.fillStyle = "rgba(56, 132, 255, 0.8)";
          context.fillRect(x, zero - point.bid * scale, barWidth, point.bid * scale);
          context.fillStyle = "rgba(255, 150, 60, 0.8)";
          context.fillRect(x, zero, barWidth, point.ask * scale);
        }
        if (!visible.length) {
          context.font = "10px Inter, system-ui, sans-serif";
          context.fillStyle = COLORS.axisText;
          context.textAlign = "left";
          context.textBaseline = "middle";
          context.fillText(heatmapData ? "No full-depth order book recorded for the candles in view" : "Loading order book…", 12, zero);
        }
        context.restore();
        const pointerTime = pointerNow && pointerNow.x < plotWidth ? firstTime + ((pointerNow.x - xOfCandle(0)) / columnWidth) * barSeconds * 1000 : Infinity;
        let focused: (typeof depth)[number] | undefined;
        for (const point of depth) {
          if (point.time > pointerTime) break;
          focused = point;
        }
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "top";
        context.fillStyle = COLORS.axisText;
        context.fillText(PANE_LABELS.depth.toUpperCase(), plotWidth + 8, top + 5);
        if (focused) {
          const total = focused.bid + focused.ask;
          const imbalance = total ? ((focused.bid - focused.ask) / total) * 100 : 0;
          context.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.fillStyle = "#8cc8ff";
          context.fillText(`Bids ${formatQuantity(focused.bid)}`, plotWidth + 8, top + 18);
          context.fillStyle = "#ffc58a";
          context.fillText(`Asks ${formatQuantity(focused.ask)}`, plotWidth + 8, top + 32);
          context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.fillStyle = signedColor(imbalance);
          context.fillText(`${imbalance > 0 ? "+" : ""}${imbalance.toFixed(1)}% ${imbalance > 0 ? "bid heavy" : imbalance < 0 ? "ask heavy" : "balanced"}`, plotWidth + 8, top + 46);
        }
      };

      // Liquidations ($ per candle: longs down, shorts up) and open interest change (with the level
      // as text, not a second scale).
      const drawDerivativesPane = (kind: "liq" | "oi", top: number) => {
        const zero = top + PANE_HEIGHT / 2;
        const barWidth = Math.max(1, Math.min(columnWidth - 2, columnWidth * 0.7));
        const { liquidations: liquidationData, openInterest: interest } = dataRef.current;
        const byTime = new Map((liquidationData?.bars ?? []).map((bar) => [bar.time, bar]));
        const up: number[] = [];
        const down: number[] = [];
        for (let index = 0; index < count; index += 1) {
          if (kind === "liq") {
            const bar = byTime.get(candles[index].time.getTime());
            up.push(bar?.shortUsd ?? 0);
            down.push(bar?.longUsd ?? 0);
          } else {
            const change = interest?.[index]?.change ?? 0;
            up.push(Math.max(0, change));
            down.push(Math.max(0, -change));
          }
        }
        let limit = 0;
        for (let index = firstCandle; index < lastCandle; index += 1) limit = Math.max(limit, up[index], down[index]);
        const scale = (PANE_HEIGHT / 2 - 6) / (limit || 1);
        context.save();
        context.beginPath();
        context.rect(0, top + 1, plotWidth, PANE_HEIGHT - 1);
        context.clip();
        context.strokeStyle = "rgba(148, 163, 184, 0.22)";
        context.beginPath();
        context.moveTo(0, Math.round(zero) + 0.5);
        context.lineTo(plotWidth, Math.round(zero) + 0.5);
        context.stroke();
        const upColor = kind === "liq" ? LIQUIDATION_COLORS.short : rgba(COLORS.ask, 0.8);
        const downColor = kind === "liq" ? LIQUIDATION_COLORS.long : rgba(COLORS.bid, 0.8);
        for (let index = firstCandle; index < lastCandle; index += 1) {
          const x = xOfCandle(index) + (columnWidth - barWidth) / 2;
          context.globalAlpha = index === focusIndex ? 1 : 0.8;
          if (up[index]) {
            context.fillStyle = upColor;
            context.fillRect(x, zero - Math.max(1, up[index] * scale), barWidth, Math.max(1, up[index] * scale));
          }
          if (down[index]) {
            context.fillStyle = downColor;
            context.fillRect(x, zero, barWidth, Math.max(1, down[index] * scale));
          }
        }
        context.globalAlpha = 1;
        context.restore();
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "top";
        context.fillStyle = COLORS.axisText;
        context.fillText(PANE_LABELS[kind].toUpperCase(), plotWidth + 8, top + 5);
        context.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
        if (kind === "liq") {
          const bar = candles[focusIndex] ? byTime.get(candles[focusIndex].time.getTime()) : undefined;
          context.fillStyle = LIQUIDATION_COLORS.long;
          context.fillText(`L ${formatUsd(bar?.longUsd ?? 0)}`, plotWidth + 8, top + 19);
          context.fillStyle = LIQUIDATION_COLORS.short;
          context.fillText(`S ${formatUsd(bar?.shortUsd ?? 0)}`, plotWidth + 8, top + 34);
        } else {
          const reading = interest?.[focusIndex];
          context.fillStyle = COLORS.text;
          context.fillText(reading?.value === null || reading?.value === undefined ? "—" : `${formatQuantity(reading.value)} ${unit}`, plotWidth + 8, top + 19);
          context.fillStyle = signedColor(reading?.change ?? 0);
          context.fillText(reading?.change === null || reading?.change === undefined ? "" : formatSigned(reading.change), plotWidth + 8, top + 34);
        }
      };
      // Spot vs perpetual CVD: both lines on one scale (both in the coin), broken at each session.
      const drawSpotPerpPane = (top: number) => {
        const bottom = top + PANE_HEIGHT;
        const series = dataRef.current.spotPerp ?? [];
        let low = Infinity;
        let high = -Infinity;
        for (let index = firstCandle; index < lastCandle; index += 1) {
          for (const value of [series[index]?.perp, series[index]?.spot]) {
            if (value === null || value === undefined) continue;
            low = Math.min(low, value);
            high = Math.max(high, value);
          }
        }
        if (!Number.isFinite(low)) {
          low = -1;
          high = 1;
        }
        const range = high - low || 1;
        const yOf = (value: number) => bottom - 8 - ((value - low) / range) * (PANE_HEIGHT - 18);
        context.save();
        context.beginPath();
        context.rect(0, top + 1, plotWidth, PANE_HEIGHT - 1);
        context.clip();
        if (low <= 0 && high >= 0) {
          context.strokeStyle = "rgba(148, 163, 184, 0.25)";
          context.setLineDash([2, 3]);
          context.beginPath();
          context.moveTo(0, Math.round(yOf(0)) + 0.5);
          context.lineTo(plotWidth, Math.round(yOf(0)) + 0.5);
          context.stroke();
          context.setLineDash([]);
        }
        context.lineWidth = 1.5;
        for (const venue of ["perp", "spot"] as const) {
          context.strokeStyle = VENUE_COLORS[venue];
          context.beginPath();
          let drawing = false;
          for (let index = Math.max(firstCandle - 1, 0); index < Math.min(lastCandle + 1, series.length); index += 1) {
            const point = series[index];
            const value = point?.[venue];
            const joined = drawing && series[index - 1]?.sessionStart === point?.sessionStart;
            if (value === null || value === undefined) {
              drawing = false;
              continue;
            }
            const x = xOfCandle(index) + columnWidth / 2;
            if (joined) context.lineTo(x, yOf(value));
            else context.moveTo(x, yOf(value));
            drawing = true;
          }
          context.stroke();
        }
        context.lineWidth = 1;
        context.restore();
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "top";
        context.fillStyle = COLORS.axisText;
        context.fillText(PANE_LABELS.spot.toUpperCase(), plotWidth + 8, top + 5);
        const focused = series[focusIndex];
        context.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.fillStyle = VENUE_COLORS.perp;
        context.fillText(`PERP ${focused?.perp === null || focused?.perp === undefined ? "—" : formatSigned(focused.perp)}`, plotWidth + 8, top + 19);
        context.fillStyle = VENUE_COLORS.spot;
        context.fillText(`SPOT ${focused?.spot === null || focused?.spot === undefined ? "—" : formatSigned(focused.spot)}`, plotWidth + 8, top + 34);
        if (focused && focused.perp !== null && focused.spot !== null) {
          context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.fillStyle = COLORS.axisText;
          context.fillText(`gap ${formatSigned(focused.spot - focused.perp)}`, plotWidth + 8, top + 49);
        }
      };
      const drawPane = (kind: PaneKind, top: number) => {
        const bottom = top + PANE_HEIGHT;
        context.strokeStyle = COLORS.separator;
        context.beginPath();
        context.moveTo(0, top + 0.5);
        context.lineTo(width, top + 0.5);
        context.stroke();
        if (kind === "depth") {
          drawDepthPane(top);
          return;
        }
        if (kind === "liq" || kind === "oi") {
          drawDerivativesPane(kind, top);
          return;
        }
        if (kind === "spot") {
          drawSpotPerpPane(top);
          return;
        }
        const values = candles.map((candle) => (kind === "delta" ? candle.delta : kind === "volume" ? candle.volume : candle.cvd));
        let low = Infinity;
        let high = -Infinity;
        for (let index = firstCandle; index < lastCandle; index += 1) {
          if (kind !== "cvd" && !candles[index].rows.size) continue;
          low = Math.min(low, values[index]);
          high = Math.max(high, values[index]);
        }
        if (!Number.isFinite(low)) {
          low = 0;
          high = 0;
        }
        context.save();
        context.beginPath();
        context.rect(0, top + 1, plotWidth, PANE_HEIGHT - 1);
        context.clip();
        const barWidth = Math.max(1, Math.min(columnWidth - 2, columnWidth * 0.7));
        if (kind === "delta") {
          const limit = Math.max(Math.abs(low), Math.abs(high)) || 1;
          const zero = top + PANE_HEIGHT / 2;
          const scale = (PANE_HEIGHT / 2 - 6) / limit;
          context.strokeStyle = "rgba(148, 163, 184, 0.22)";
          context.beginPath();
          context.moveTo(0, Math.round(zero) + 0.5);
          context.lineTo(plotWidth, Math.round(zero) + 0.5);
          context.stroke();
          for (let index = firstCandle; index < lastCandle; index += 1) {
            const value = values[index];
            if (!value) continue;
            const x = xOfCandle(index) + (columnWidth - barWidth) / 2;
            const size = Math.max(1, Math.abs(value) * scale);
            context.fillStyle = value > 0 ? rgba(COLORS.ask, index === focusIndex ? 1 : 0.8) : rgba(COLORS.bid, index === focusIndex ? 1 : 0.8);
            context.fillRect(x, value > 0 ? zero - size : zero, barWidth, size);
          }
        } else if (kind === "volume") {
          const scale = (PANE_HEIGHT - 10) / (high || 1);
          for (let index = firstCandle; index < lastCandle; index += 1) {
            const candle = candles[index];
            if (!candle.volume) continue;
            const up = candle.close !== null && candle.open !== null ? candle.close >= candle.open : true;
            const x = xOfCandle(index) + (columnWidth - barWidth) / 2;
            const size = Math.max(1, candle.volume * scale);
            context.fillStyle = rgba(up ? COLORS.ask : COLORS.bid, index === focusIndex ? 0.95 : 0.55);
            context.fillRect(x, bottom - size, barWidth, size);
          }
        } else {
          const range = high - low || 1;
          const yOf = (value: number) => bottom - 8 - ((value - low) / range) * (PANE_HEIGHT - 18);
          if (low <= 0 && high >= 0) {
            context.strokeStyle = "rgba(148, 163, 184, 0.25)";
            context.setLineDash([2, 3]);
            context.beginPath();
            context.moveTo(0, Math.round(yOf(0)) + 0.5);
            context.lineTo(plotWidth, Math.round(yOf(0)) + 0.5);
            context.stroke();
            context.setLineDash([]);
          }
          context.lineWidth = 1.5;
          for (let index = Math.max(firstCandle, 1); index < lastCandle; index += 1) {
            const previous = candles[index - 1];
            const current = candles[index];
            // The CVD restarts at each session; do not join across a reset.
            if (previous.sessionStart !== current.sessionStart) continue;
            context.strokeStyle = current.cvd >= previous.cvd ? COLORS.askStrong : COLORS.bidStrong;
            context.beginPath();
            context.moveTo(xOfCandle(index - 1) + columnWidth / 2, yOf(previous.cvd));
            context.lineTo(xOfCandle(index) + columnWidth / 2, yOf(current.cvd));
            context.stroke();
          }
          context.lineWidth = 1;
        }
        context.restore();
        // Label and the focused candle's value on the right.
        const focused = candles[focusIndex];
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "top";
        context.fillStyle = COLORS.axisText;
        context.fillText(PANE_LABELS[kind].toUpperCase(), plotWidth + 8, top + 5);
        if (focused) {
          const value = values[focusIndex];
          context.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.fillStyle = kind === "volume" ? COLORS.text : signedColor(value);
          context.fillText(kind === "volume" ? formatQuantity(value) : formatSigned(value), plotWidth + 8, top + 19);
          if (kind === "delta" && focused.volume) {
            context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
            context.fillStyle = COLORS.axisText;
            context.fillText(`${((value / focused.volume) * 100).toFixed(1)}% of vol`, plotWidth + 8, top + 35);
          }
        }
      };
      let paneTop = timeY + TIME_AXIS_HEIGHT;
      for (const kind of paneKinds) {
        drawPane(kind, paneTop);
        paneTop += PANE_HEIGHT;
      }

      // ---- Per-candle stats table (optional) --------------------------------------
      const summaryY = paneTop;
      if (stats) {
        let maxAbsDelta = 0;
        let maxVolume = 0;
        let maxTrades = 0;
        for (let index = firstCandle; index < lastCandle; index += 1) {
          maxAbsDelta = Math.max(maxAbsDelta, Math.abs(candles[index].delta));
          maxVolume = Math.max(maxVolume, candles[index].volume);
          maxTrades = Math.max(maxTrades, candles[index].bar.trades ?? 0);
        }
        context.save();
        context.beginPath();
        context.rect(0, summaryY, plotWidth, height - summaryY);
        context.clip();
        for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
          const candle = candles[candleIndex];
          const x = xOfCandle(candleIndex);
          const centerX = x + columnWidth / 2;
          const share = candle.volume ? (candle.delta / candle.volume) * 100 : 0;
          // Full text, then a compact form for narrower bars; below that only the shading.
          const values: [string, string, string][] = [
            [formatQuantity(candle.volume), compactNumber(candle.volume), COLORS.text],
            [formatSigned(candle.delta), `${candle.delta > 0 ? "+" : ""}${compactNumber(candle.delta)}`, signedColor(candle.delta)],
            candle.volume ? [`${share > 0 ? "+" : ""}${share.toFixed(1)}%`, `${share > 0 ? "+" : ""}${Math.round(share)}`, signedColor(share)] : ["—", "—", COLORS.axisText],
            [String(candle.bar.trades ?? 0), compactNumber(candle.bar.trades ?? 0), COLORS.axisText],
          ];
          const candleSignals = marks.filter((signal) => Math.round((Date.parse(signal.time) - firstTime) / (barSeconds * 1000)) === candleIndex);
          if (candleSignals.length) {
            // Signals row: one coloured letter per signal, always visible whatever the price scroll.
            const rowY = summaryY + 4 * SUMMARY_ROW_HEIGHT + 2;
            const chip = 12;
            const fits = Math.max(1, Math.floor((columnWidth - 4) / (chip + 2)));
            const shown = candleSignals.slice(0, fits);
            const totalWidth = shown.length * (chip + 2) - 2;
            shown.forEach((signal, position) => {
              const chipX = centerX - totalWidth / 2 + position * (chip + 2);
              context.globalAlpha = (selected && signalKey(signal) !== selected ? 0.35 : 1) * (signal.provisional ? 0.7 : 1);
              context.fillStyle = SIGNAL_COLORS[signal.direction];
              context.beginPath();
              context.roundRect(chipX, rowY, chip, chip, 3);
              context.fill();
              context.fillStyle = "#ffffff";
              context.font = "700 9px Inter, system-ui, sans-serif";
              context.textAlign = "center";
              context.textBaseline = "middle";
              context.fillText(candleSignals.length > fits && position === fits - 1 ? `+${candleSignals.length - fits + 1}` : SIGNAL_LABELS[signal.kind].letter, chipX + chip / 2, rowY + chip / 2 + 0.5);
              context.globalAlpha = 1;
            });
          }
          // Shading carries the table when bars are too narrow for numbers: volume and trades
          // scale with the window's maximum, delta and delta % with their size and sign.
          const shade = (row: number, color: string) => {
            context.fillStyle = color;
            context.fillRect(x + 1, summaryY + row * SUMMARY_ROW_HEIGHT + 1, Math.max(1, columnWidth - 2), SUMMARY_ROW_HEIGHT - 2);
          };
          if (maxVolume > 0 && candle.volume > 0) shade(0, `rgba(148, 163, 184, ${(0.04 + 0.26 * (candle.volume / maxVolume)).toFixed(3)})`);
          if (maxAbsDelta > 0 && candle.delta !== 0) shade(1, rgba(candle.delta > 0 ? COLORS.ask : COLORS.bid, 0.08 + 0.32 * (Math.abs(candle.delta) / maxAbsDelta)));
          if (candle.volume && share !== 0) shade(2, rgba(share > 0 ? COLORS.ask : COLORS.bid, 0.06 + 0.3 * Math.min(1, Math.abs(share) / 50)));
          if (maxTrades > 0 && (candle.bar.trades ?? 0) > 0) shade(3, `rgba(148, 163, 184, ${(0.04 + 0.22 * ((candle.bar.trades ?? 0) / maxTrades)).toFixed(3)})`);
          context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.textAlign = "center";
          context.textBaseline = "middle";
          // Below ~30 px a bar cannot hold a readable number: shading only (exact values beside the labels).
          const room = columnWidth >= 30 ? columnWidth - 4 : 0;
          values.forEach(([full, compact, color], row) => {
            const empty = !candle.rows.size && row !== 3;
            const text = empty ? "—" : context.measureText(full).width <= room ? full : context.measureText(compact).width <= room ? compact : null;
            if (text === null || room === 0) return;
            context.fillStyle = color;
            context.fillText(text, centerX, summaryY + row * SUMMARY_ROW_HEIGHT + SUMMARY_ROW_HEIGHT / 2);
          });
          context.strokeStyle = COLORS.grid;
          context.beginPath();
          context.moveTo(Math.round(x + columnWidth) - 0.5, summaryY);
          context.lineTo(Math.round(x + columnWidth) - 0.5, height);
          context.stroke();
        }
        context.restore();
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "middle";
        // The focused bar's exact values beside the labels, whatever the bar width.
        const focusedBar = candles[focusIndex];
        const focusedShare = focusedBar?.volume ? (focusedBar.delta / focusedBar.volume) * 100 : 0;
        const focusedSignals = focusedBar ? marks.filter((signal) => Math.round((Date.parse(signal.time) - firstTime) / (barSeconds * 1000)) === focusIndex) : [];
        const exact: [string, string][] = focusedBar
          ? [
            [focusedBar.volume.toLocaleString("en-US", { maximumFractionDigits: 3 }), COLORS.text],
            [formatSigned(focusedBar.delta), signedColor(focusedBar.delta)],
            [focusedBar.volume ? `${focusedShare > 0 ? "+" : ""}${focusedShare.toFixed(1)}%` : "—", signedColor(focusedShare)],
            [(focusedBar.bar.trades ?? 0).toLocaleString("en-US"), COLORS.text],
            [focusedSignals.map((signal) => SIGNAL_LABELS[signal.kind].letter).join(" ") || "—", COLORS.text],
          ]
          : [];
        SUMMARY_LABELS.forEach((label, row) => {
          const rowY = summaryY + row * SUMMARY_ROW_HEIGHT + SUMMARY_ROW_HEIGHT / 2;
          if (exact[row]) {
            context.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
            context.textAlign = "right";
            context.fillStyle = exact[row][1];
            context.fillText(exact[row][0], width - 8, rowY);
            context.font = "9px Inter, system-ui, sans-serif";
            context.textAlign = "left";
          }
          context.fillStyle = COLORS.axisText;
          context.fillText(label.toUpperCase(), plotWidth + 8, rowY);
          context.strokeStyle = COLORS.grid;
          context.beginPath();
          context.moveTo(0, Math.round(summaryY + row * SUMMARY_ROW_HEIGHT) + 0.5);
          context.lineTo(width, Math.round(summaryY + row * SUMMARY_ROW_HEIGHT) + 0.5);
          context.stroke();
        });
      }

      // ---- OHLC legend (focused candle) -------------------------------------------
      const legendCandle = candles[focusIndex];
      if (legendCandle) {
        const parts: [string, string][] = [[`${dateFormat.format(legendCandle.time)} ${timeFormat.format(legendCandle.time)}`, COLORS.text]];
        const priceText = (value: number) => new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 }).format(value);
        if (legendCandle.open !== null && legendCandle.high !== null && legendCandle.low !== null && legendCandle.close !== null) {
          const change = legendCandle.close - legendCandle.open;
          const changeColor = change > 0 ? COLORS.askStrong : change < 0 ? COLORS.bidStrong : COLORS.axisText;
          parts.push(["O", COLORS.axisText], [priceText(legendCandle.open), changeColor], ["H", COLORS.axisText], [priceText(legendCandle.high), changeColor],
            ["L", COLORS.axisText], [priceText(legendCandle.low), changeColor], ["C", COLORS.axisText], [priceText(legendCandle.close), changeColor],
            [`${change >= 0 ? "+" : ""}${change.toFixed(1)} (${change >= 0 ? "+" : ""}${((change / legendCandle.open) * 100).toFixed(2)}%)`, changeColor]);
        } else {
          parts.push(["no trades", COLORS.axisText]);
        }
        parts.push(["Vol", COLORS.axisText], [formatQuantity(legendCandle.volume), COLORS.text], ["Δ", COLORS.axisText], [formatSigned(legendCandle.delta), signedColor(legendCandle.delta)],
          ["Trades", COLORS.axisText], [(legendCandle.bar.trades ?? 0).toLocaleString("en-US"), COLORS.text]);
        context.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
        const gapAfter = (index: number) => (parts[index][1] === COLORS.axisText && index + 1 < parts.length && parts[index + 1][1] !== COLORS.axisText ? 4 : 10);
        const legendWidth = parts.reduce((sum, [text], index) => sum + context.measureText(text).width + gapAfter(index), 12);
        context.fillStyle = "rgba(10, 14, 20, 0.82)";
        context.fillRect(6, 6, Math.min(legendWidth, plotWidth - 12), 20);
        context.textAlign = "left";
        context.textBaseline = "middle";
        let cursor = 12;
        parts.forEach(([text, color], index) => {
          if (cursor > plotWidth - 20) return;
          context.fillStyle = color;
          context.fillText(text, cursor, 16.5);
          cursor += context.measureText(text).width + gapAfter(index);
        });
      }

      // ---- Liquidity colour scale (BTC per row) ------------------------------------
      // Bottom-left, above the signal chips: the right edge belongs to the level and wall labels.
      context.save();
      context.translate(0, plotHeight - 100);
      if (liquidityView && style === "cumulative" && bandSizes.length) {
        // Depth bands: one swatch per band, asks over bids, labelled with the size range.
        const labels = [`<${formatQuantity(bandSizes[0])}`, ...bandSizes.slice(1).map((size, index) => `${formatQuantity(bandSizes[index])}–${formatQuantity(size)}`), `>${formatQuantity(bandSizes[bandSizes.length - 1])}`];
        const boxWidth = 196;
        const boxX = 8;
        const cellWidth = (boxWidth - 12) / labels.length;
        context.fillStyle = "rgba(10, 14, 20, 0.88)";
        context.fillRect(boxX, 6, boxWidth, 48);
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillStyle = COLORS.axisText;
        context.fillText(`${unit} TO TRADE THROUGH, FROM PRICE`, boxX + 6, 13, boxWidth - 12);
        labels.forEach((label, band) => {
          const x = boxX + 6 + band * cellWidth;
          context.fillStyle = depthBandColor("ask", band);
          context.fillRect(x, 20, cellWidth - 2, 7);
          context.fillStyle = depthBandColor("bid", band);
          context.fillRect(x, 28, cellWidth - 2, 7);
          context.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.fillStyle = COLORS.text;
          context.textAlign = "center";
          context.fillText(label, x + (cellWidth - 2) / 2, 45);
        });
      } else if (liquidityView && style === "levels") {
        const boxWidth = 196;
        const boxX = 8;
        const barX = boxX + 30;
        const barWidth = boxWidth - 38;
        context.fillStyle = "rgba(10, 14, 20, 0.88)";
        context.fillRect(boxX, 6, boxWidth, 58);
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillStyle = COLORS.axisText;
        context.fillText("SWING LEVELS · VOLUME OF SWING CANDLE", boxX + 6, 13, boxWidth - 12);
        for (const [y, side, label] of [[22, "ask", "Highs"], [31, "bid", "Lows"]] as const) {
          context.fillStyle = COLORS.axisText;
          context.fillText(label, boxX + 6, y + 3);
          for (let offset = 0; offset < barWidth; offset += 2) {
            context.fillStyle = rgba(LEVEL_RGB[side], 0.55 + 0.45 * (offset / barWidth));
            context.fillRect(barX + offset, y, 2, 6);
          }
        }
        context.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.fillStyle = COLORS.text;
        context.fillText("$0", barX, 45);
        context.textAlign = "right";
        context.fillText(`${formatUsd(swingPeak)} max`, barX + barWidth, 45);
        context.textAlign = "left";
        context.fillStyle = COLORS.axisText;
        context.fillText("Faint line: already swept by price", boxX + 6, 57, boxWidth - 12);
      } else if (liquidityView && style === "walllines" && heatScale > 0) {
        const boxWidth = 196;
        const boxX = 8;
        const barX = boxX + 30;
        const barWidth = boxWidth - 38;
        context.fillStyle = "rgba(10, 14, 20, 0.88)";
        context.fillRect(boxX, 6, boxWidth, 58);
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillStyle = COLORS.axisText;
        const rowLabel = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(priceStep);
        context.fillText(`LEVELS ≥ ${formatQuantity(heatScale)} ${unit} PER ${rowLabel} ROW`, boxX + 6, 13, boxWidth - 12);
        for (const [y, side, label] of [[22, "bid", "Bids"], [31, "ask", "Asks"]] as const) {
          context.fillStyle = COLORS.axisText;
          context.fillText(label, boxX + 6, y + 3);
          for (let offset = 0; offset < barWidth; offset += 2) {
            context.fillStyle = rgba(LEVEL_RGB[side], 0.45 + 0.55 * (offset / barWidth));
            context.fillRect(barX + offset, y, 2, 6);
          }
        }
        context.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.fillStyle = COLORS.text;
        context.fillText(formatQuantity(heatScale), barX, 45);
        context.textAlign = "right";
        context.fillText(`${formatQuantity(Math.max(levelPeak, heatScale))} max`, barX + barWidth, 45);
        context.textAlign = "left";
        context.fillStyle = COLORS.axisText;
        context.fillText("●  traded into     ×  pulled first", boxX + 6, 57);
      } else if (liquidityView && heatScale > 0) {
        const boxWidth = 180;
        const boxX = 8;
        const twoSided = style === "bidask" || style === "walls";
        const barX = boxX + (twoSided ? 30 : 6);
        const barWidth = boxX + boxWidth - 8 - barX;
        // Walls: the last 15% of the bar stands for "at or above full scale".
        const fullX = barWidth * (style === "walls" ? 0.85 : 1);
        context.fillStyle = "rgba(10, 14, 20, 0.88)";
        context.fillRect(boxX, 6, boxWidth, 44);
        context.font = "9px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillStyle = COLORS.axisText;
        const rowLabel = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(priceStep);
        context.fillText(style === "cumulative" ? `${unit} BETWEEN PRICE AND ROW (${rowLabel} ROWS)` : `RESTING ${unit} PER ${rowLabel} ROW (AVG)`, boxX + 6, 13, boxWidth - 12);
        const bars = twoSided ? ([[22, 6, "bid", "Bids"], [31, 6, "ask", "Asks"]] as const) : ([[22, 15, "bid", ""]] as const);
        for (const [y, barHeight, side, label] of bars) {
          if (label) {
            context.fillStyle = COLORS.axisText;
            context.fillText(label, boxX + 6, y + 3);
          }
          // Linear in BTC; the part under the lower cut-off is not drawn on the map either.
          for (let offset = 0; offset < barWidth; offset += 2) {
            const share = offset / fullX;
            context.fillStyle = share < filter ? COLORS.background : liquidityColor(style, side, share);
            context.fillRect(barX + offset, y, 2, barHeight);
          }
        }
        if (filter > 0) {
          context.fillStyle = COLORS.axisText;
          context.fillRect(barX + filter * fullX, 21, 1, 17);
        }
        context.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.fillStyle = COLORS.text;
        context.fillText(filter > 0 ? `≥${formatQuantity(heatScale * filter)}` : "0", barX, 45);
        context.textAlign = "center";
        if (filter < 0.4) context.fillText(formatQuantity(heatScale / 2), barX + fullX / 2, 45);
        context.textAlign = "right";
        context.fillText(style === "walls" ? `≥ ${formatQuantity(heatScale)}` : `${formatQuantity(heatScale)}+`, barX + barWidth, 45);
      }
      context.restore();

      // ---- Linked crosshair: the pointer on the terminal's other chart ----------
      const linked = linkedRef.current;
      if (!pointerRef.current && linked) {
        context.save();
        context.setLineDash([3, 3]);
        context.strokeStyle = "rgba(226, 232, 240, 0.5)";
        context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textBaseline = "middle";
        const x = Math.round(xOfTime(linked.time)) + 0.5;
        if (x >= 0 && x <= plotWidth) {
          context.beginPath();
          context.moveTo(x, 0);
          context.lineTo(x, height);
          context.stroke();
          const moment = new Date(linked.time);
          const label = `${dateFormat.format(moment)} ${moment.toLocaleTimeString([], { hour12: false })}`;
          const labelWidth = context.measureText(label).width + 12;
          const labelX = clamp(x - labelWidth / 2, 0, plotWidth - labelWidth);
          context.fillStyle = "#1e293b";
          context.fillRect(labelX, timeY + 2, labelWidth, TIME_AXIS_HEIGHT - 4);
          context.fillStyle = "#cbd5e1";
          context.textAlign = "center";
          context.fillText(label, labelX + labelWidth / 2, timeY + TIME_AXIS_HEIGHT / 2);
        }
        const y = Math.round(yOfPrice(linked.price)) + 0.5;
        if (linked.market === dataRef.current.market && Number.isFinite(linked.price) && y >= 0 && y <= plotHeight) {
          context.beginPath();
          context.moveTo(0, y);
          context.lineTo(plotWidth, y);
          context.stroke();
          context.fillStyle = "#1e293b";
          context.fillRect(axisX + 2, y - 8, PRICE_AXIS_WIDTH - 4, 16);
          context.fillStyle = "#cbd5e1";
          context.textAlign = "right";
          context.fillText(priceFormat.format(linked.price), width - 6, y);
        }
        context.restore();
      }

      // ---- Crosshair and tooltip ------------------------------------------
      const pointer = pointerRef.current;
      const overChip = pointer !== null && edgeChipsRef.current.some((box) => pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom);
      if (pointer && !overChip && pointer.x < plotWidth) {
        // Vertical line through the plot and every pane, with the candle's time on the axis.
        context.strokeStyle = COLORS.crosshair;
        context.beginPath();
        context.moveTo(Math.round(pointer.x) + 0.5, 0);
        context.lineTo(Math.round(pointer.x) + 0.5, height);
        context.stroke();
        const hovered = candles[Math.floor(count - (plotWidth + viewport.offsetX - pointer.x) / columnWidth)];
        if (hovered) {
          const label = `${dateFormat.format(hovered.time)} ${timeFormat.format(hovered.time)}`;
          context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
          const labelWidth = context.measureText(label).width + 12;
          const labelX = clamp(pointer.x - labelWidth / 2, 0, plotWidth - labelWidth);
          context.fillStyle = "#334155";
          context.fillRect(labelX, timeY + 2, labelWidth, TIME_AXIS_HEIGHT - 4);
          context.fillStyle = "#f8fafc";
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(label, labelX + labelWidth / 2, timeY + TIME_AXIS_HEIGHT / 2);
        }
      }
      if (pointer && !overChip && pointer.x < plotWidth && pointer.y < plotHeight) {
        const hoveredIndex = Math.floor(center + (midY - pointer.y) / rowHeight);
        const candleIndex = Math.floor(count - (plotWidth + viewport.offsetX - pointer.x) / columnWidth);
        const rowY = rowTop(hoveredIndex);
        context.fillStyle = "rgba(226, 232, 240, 0.05)";
        context.fillRect(0, rowY, plotWidth, rowHeight);
        context.strokeStyle = COLORS.crosshair;
        context.beginPath();
        context.moveTo(0, Math.round(rowY + rowHeight / 2) + 0.5);
        context.lineTo(plotWidth, Math.round(rowY + rowHeight / 2) + 0.5);
        context.stroke();
        context.fillStyle = "#334155";
        context.fillRect(axisX + 2, rowY + rowHeight / 2 - 8, PRICE_AXIS_WIDTH - 4, 16);
        context.fillStyle = "#f8fafc";
        context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textAlign = "right";
        context.textBaseline = "middle";
        context.fillText(priceFormat.format(hoveredIndex * priceStep), width - 6, rowY + rowHeight / 2);

        // Resting size at the hovered row in the hovered slice, and the total resting between
        // that row and the slice's last traded price (what price must trade through to get there).
        const restingLines = (candleTime: number, offsetInColumn: number, index: number): string[] => {
          const slices = liquidity?.candles.get(candleTime);
          if (!liquidity || !slices) return [];
          const sliceIndex = clamp(Math.floor((offsetInColumn / columnWidth) * liquidity.slicesPerCandle), 0, liquidity.slicesPerCandle - 1);
          const slice = slices[sliceIndex];
          const cell = slice?.get(index);
          const lines = [cell ? `Resting (slice avg)  bid ${formatQuantity(cell.bid)}  ask ${formatQuantity(cell.ask)} ${unit}` : "Resting (slice avg)  none in book"];
          const sliceTime = candleTime + sliceIndex * liquidity.sliceSeconds * 1000;
          const traded = liquidity.prices.find((point) => point.time === sliceTime);
          if (slice && traded) {
            const priceIndex = Math.floor(traded.close / priceStep);
            let total = 0;
            for (const [row, resting] of slice) {
              if (index < priceIndex && row >= index && row <= priceIndex) total += resting.bid;
              if (index > priceIndex && row <= index && row >= priceIndex) total += resting.ask;
            }
            if (index !== priceIndex) lines.push(`${index < priceIndex ? "Bids from here up to" : "Asks from"} ${priceFormat.format(traded.close)}${index < priceIndex ? "" : " up to here"}  ${formatQuantity(total)} ${unit}`);
            if (!liquidity.full.has(sliceTime)) lines.push("Top order book levels only at this time");
          }
          return lines;
        };
        const signalLines = () => {
          const hit = [...markerBoxesRef.current].reverse().find((box) => pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom);
          if (!hit) return [];
          const { signal } = hit;
          const lines = [
            `${SIGNAL_LABELS[signal.kind].name} · ${signal.direction}${signal.provisional ? " · provisional (bar still forming)" : ""}`,
            signal.summary,
          ];
          if (signal.origin_time) {
            const origin = new Date(signal.origin_time);
            lines.push(`Trap formed in the ${origin.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })} bar`);
          }
          if (signal.book?.available) {
            lines.push(`Resting ${signal.book.side} at level ${signal.book.resting_at_level} ${unit} (row avg ${signal.book.mean_resting_row})${signal.book.wall ? " · wall" : ""}`);
          } else if (signal.book && !signal.book.available) {
            lines.push("No order book recorded for this bar");
          }
          if (signal.mtf) {
            const minutes = signal.mtf.higher_seconds / 60;
            const higher = minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`;
            lines.push(`${higher} flow: previous bar ${signal.mtf.flow_agreement} (Δ ${signal.mtf.previous_delta ?? "n/a"}), current so far ${signal.mtf.current_agreement}`);
          }
          return lines;
        };
        const cellOrderLines = () => {
          const cell = cellOrders.get(`${candleIndex}:${hoveredIndex}`);
          if (!cell) return [];
          return cell.orders.map((order) => {
            const time = new Date(order.event_time);
            // One order often sweeps several rows; it is marked on its average-price row.
            const swept = order.low !== order.high ? ` (swept ${order.low}–${order.high})` : "";
            return `Big ${order.aggressor_side.toLowerCase()} ${formatQuantity(Number(order.quantity))} ${unit} @ ${order.vwap} avg${swept} · ${time.toLocaleTimeString([], { hour12: false })} · ${order.fills} fills`;
          });
        };
        const liquidationLines = () => {
          let nearest: (typeof liquidationMarksRef.current)[number] | null = null;
          for (const mark of liquidationMarksRef.current) {
            const distance = Math.hypot(mark.x - pointer.x, mark.y - pointer.y);
            if (distance <= mark.radius + 3 && (!nearest || distance < Math.hypot(nearest.x - pointer.x, nearest.y - pointer.y))) nearest = mark;
          }
          if (!nearest) return [];
          const { order } = nearest;
          const time = new Date(order.time);
          return [
            `${order.side === "SELL" ? "Long" : "Short"} liquidated ${formatQuantity(order.quantity)} ${unit} @ ${priceFormat.format(order.price)} (${formatUsd(order.price * order.quantity)})`,
            `  ${time.toLocaleTimeString([], { hour12: false })} · Binance reports at most one a second`,
          ];
        };
        const pulledWallTooltip = () => {
          let nearest: (typeof pulledWallMarksRef.current)[number] | null = null;
          for (const mark of pulledWallMarksRef.current) {
            const distance = Math.hypot(mark.x - pointer.x, mark.y - pointer.y);
            if (distance <= mark.half + 4 && (!nearest || distance < Math.hypot(nearest.x - pointer.x, nearest.y - pointer.y))) nearest = mark;
          }
          return nearest ? pulledWallLines(nearest.wall, unit, (value) => priceFormat.format(value), formatQuantity) : [];
        };
        const bubbleLines = () => {
          let nearest: LargeOrder | null = null;
          let nearestDistance = Infinity;
          for (const order of bigOrders) {
            const distance = Math.hypot(xOfTime(Date.parse(order.event_time)) - pointer.x, yOfPrice(Number(order.vwap)) - pointer.y);
            if (distance <= bubbleRadius(Number(order.quantity)) && distance < nearestDistance) {
              nearest = order;
              nearestDistance = distance;
            }
          }
          if (!nearest) return [];
          const time = new Date(nearest.event_time);
          return [
            `Large ${nearest.aggressor_side} ${formatQuantity(Number(nearest.quantity))} ${unit} @ ${nearest.vwap}`,
            `  ${time.toLocaleTimeString([], { hour12: false })}.${String(time.getMilliseconds()).padStart(3, "0")} · ${nearest.fills} fills · ${nearest.low}–${nearest.high}`,
          ];
        };
        const candle = candles[candleIndex];
        if (candle) {
          const row = candle.rows.get(hoveredIndex);
          // The liquidity map leads with resting size; the footprint with traded size.
          const traded = [
            row ? `Traded  bid ${formatQuantity(row.bid)}  ×  ask ${formatQuantity(row.ask)}` : "No trades at this level",
            row ? `Δ ${formatSigned(row.delta)}   Vol ${formatQuantity(row.volume)}` : "",
          ];
          const resting = restingLines(candle.time.getTime(), pointer.x - xOfCandle(candleIndex), hoveredIndex);
          const clock = (time: number) => new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
          const level = levels.find((item) => item.row === hoveredIndex && pointer.x >= xOfTime(item.start) && pointer.x <= levelEnd(item) + 4);
          const swing = swings.find((item) => Math.abs(yOfPrice(item.price) - pointer.y) <= 4 && pointer.x >= swingX(item.index) - 4 && pointer.x <= swingRight(item) + 4);
          const bookRow = swing && liveBook ? bookRows(liveBook, priceStep).get(rowIndexOfRawPrice(swing.price, priceStep)) : undefined;
          const swingInfo = swing
            ? [
              `Swing ${swing.side} ${priceFormat.format(swing.price)} · ${clock(candles[swing.index].time.getTime())} candle`,
              `Candle volume ${formatQuantity(swing.volume)} ${unit} (${formatUsd(swing.volume * swing.price)})`,
              swing.sweptAt === null
                ? "Not swept yet"
                : `Swept by the ${clock(candles[swing.sweptAt].time.getTime())} candle (${swing.sweptAt - swing.index} bars later)`,
              ...(bookRow ? [`Book now at this row: bid ${formatQuantity(bookRow.bid)}  ask ${formatQuantity(bookRow.ask)} ${unit}`] : []),
            ]
            : [];
          const levelInfo = level
            ? [
              `${level.side === "bid" ? "Bid" : "Ask"} level since ${clock(level.start)} · peak ${formatQuantity(level.max)} ${unit} (${formatUsd(level.max * (level.row + 0.5) * priceStep)})`,
              level.active
                ? `Still standing, latest slice ${formatQuantity(level.latest)} ${unit}`
                : level.outcome === "traded"
                  ? `Ended ${clock(level.last)}: price traded into it`
                  : level.outcome === "pulled"
                    ? `Ended ${clock(level.last)}: pulled before price reached it`
                    : `Ended ${clock(level.last)}`,
            ]
            : [];
          const lines = [
            `Row ${priceFormat.format(hoveredIndex * priceStep)} – ${priceFormat.format((hoveredIndex + 1) * priceStep)}`,
            // Levels is about price and traded volume; the resting-book lines would only distract.
            ...(liquidityView ? [...swingInfo, ...levelInfo, ...(style === "levels" ? [] : resting), ...traded] : traded),
            ...bubbleLines(),
            ...liquidationLines(),
            ...pulledWallTooltip(),
            ...cellOrderLines(),
          ].filter(Boolean);
          const signalInfo = signalLines();
          if (signalInfo.length) lines.splice(0, lines.length, ...signalInfo);
          context.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
          const boxWidth = Math.max(...lines.map((line) => context.measureText(line).width)) + 16;
          const boxHeight = lines.length * 15 + 10;
          const boxX = pointer.x + 16 + boxWidth > plotWidth ? pointer.x - boxWidth - 12 : pointer.x + 16;
          const boxY = clamp(pointer.y + 14, 4, plotHeight - boxHeight - 4);
          context.fillStyle = "rgba(15, 23, 34, 0.96)";
          context.fillRect(boxX, boxY, boxWidth, boxHeight);
          context.strokeStyle = "#334155";
          context.strokeRect(boxX + 0.5, boxY + 0.5, boxWidth - 1, boxHeight - 1);
          context.textAlign = "left";
          context.textBaseline = "top";
          lines.forEach((line, index) => {
            context.fillStyle = index === 0 ? COLORS.axisText : COLORS.text;
            context.fillText(line, boxX + 8, boxY + 6 + index * 15);
          });
        }
      }
      // Signals row tooltip: what the coloured letters under a candle are.
      if (stats && pointer && pointer.x < plotWidth && pointer.y >= summaryY + 4 * SUMMARY_ROW_HEIGHT && pointer.y < summaryY + 5 * SUMMARY_ROW_HEIGHT) {
        const candleIndex = Math.floor(count - (plotWidth + viewport.offsetX - pointer.x) / columnWidth);
        const inCandle = marks.filter((signal) => Math.round((Date.parse(signal.time) - firstTime) / (barSeconds * 1000)) === candleIndex);
        if (inCandle.length) {
          const lines = inCandle.map((signal) => `${signal.direction === "bullish" ? "▲" : "▼"} ${SIGNAL_LABELS[signal.kind].name}${signal.provisional ? " (provisional)" : ""} · ${signal.price}`);
          context.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
          const boxWidth = Math.max(...lines.map((line) => context.measureText(line).width)) + 16;
          const boxHeight = lines.length * 15 + 10;
          const boxX = clamp(pointer.x - boxWidth / 2, 4, plotWidth - boxWidth - 4);
          const boxY = summaryY + 4 * SUMMARY_ROW_HEIGHT - boxHeight - 6;
          context.fillStyle = "rgba(15, 23, 34, 0.96)";
          context.fillRect(boxX, boxY, boxWidth, boxHeight);
          context.strokeStyle = "#334155";
          context.strokeRect(boxX + 0.5, boxY + 0.5, boxWidth - 1, boxHeight - 1);
          context.textAlign = "left";
          context.textBaseline = "top";
          lines.forEach((line, index) => {
            context.fillStyle = inCandle[index].direction === "bullish" ? COLORS.askStrong : COLORS.bidStrong;
            context.fillText(line, boxX + 8, boxY + 6 + index * 15);
          });
        }
      }
    };

    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(draw);
    };
    scheduleRef.current = schedule;

    const setFollow = (value: boolean) => {
      if (viewportRef.current.follow !== value) {
        viewportRef.current.follow = value;
        setFollowing(value);
      }
    };

    const zoomRows = (factor: number, anchorY?: number) => {
      const viewport = viewportRef.current;
      const { plotHeight } = layout();
      const midY = plotHeight / 2;
      const next = clamp(viewport.rowHeight * factor, ROW_HEIGHT.min, ROW_HEIGHT.max);
      if (viewport.centerIndex !== null && anchorY !== undefined && !viewport.follow) {
        // Keep the price under the cursor fixed while zooming.
        const anchorIndex = viewport.centerIndex + (midY - anchorY) / viewport.rowHeight;
        viewport.centerIndex = anchorIndex - (midY - anchorY) / next;
      }
      viewport.rowHeight = next;
      schedule();
    };

    const zoomColumns = (factor: number, anchorX?: number) => {
      const viewport = viewportRef.current;
      const { plotWidth } = layout();
      const count = dataRef.current.indexed.length;
      const next = clamp(viewport.columnWidth * factor, COLUMN_WIDTH.min, COLUMN_WIDTH.max);
      // Keep the candle under the cursor (or the right edge) where it is.
      const x = anchorX ?? plotWidth;
      const index = count - (plotWidth + viewport.offsetX - x) / viewport.columnWidth;
      viewport.columnWidth = next;
      viewport.offsetX = clamp((count - index) * next - plotWidth + x, -plotWidth / 2, Math.max(0, count * next - next * 2));
      schedule();
    };

    const panBy = (dx: number, dy: number) => {
      const viewport = viewportRef.current;
      const { plotWidth } = layout();
      const count = dataRef.current.indexed.length;
      const maxOffset = Math.max(0, count * viewport.columnWidth - viewport.columnWidth * 2);
      viewport.offsetX = clamp(viewport.offsetX + dx, -plotWidth / 2, maxOffset);
      if (dy !== 0 && viewport.centerIndex !== null) {
        viewport.centerIndex += dy / viewport.rowHeight;
        setFollow(false);
      }
      schedule();
    };

    type Zone = "plot" | "price-axis" | "time-axis" | "pane" | "side";
    const zoneAt = (x: number, y: number): Zone => {
      const { plotWidth, plotHeight, width } = layout();
      if (y < plotHeight) return x < plotWidth ? "plot" : x >= width - PRICE_AXIS_WIDTH ? "price-axis" : "side";
      if (y < plotHeight + TIME_AXIS_HEIGHT) return x < plotWidth ? "time-axis" : "side";
      return x < plotWidth ? "pane" : "side";
    };

    // Standard chart controls: wheel zooms time around the cursor, ⌘/Ctrl+wheel (and trackpad
    // pinch) zooms price, horizontal scrolling pans, the price axis zooms price.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const zone = zoneAt(x, y);
      const zoom = Math.exp(-event.deltaY * 0.0025);
      if (zone === "price-axis" || event.ctrlKey || event.metaKey) {
        zoomRows(zoom, zone === "plot" ? y : undefined);
      } else if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey) {
        panBy(-(event.shiftKey ? event.deltaY : event.deltaX), 0);
      } else if (event.altKey) {
        panBy(0, -event.deltaY);
      } else {
        zoomColumns(zoom, zone === "plot" || zone === "pane" || zone === "time-axis" ? x : undefined);
      }
    };

    const chartPoint = (x: number, y: number): DrawingPoint | null => {
      const map = mapRef.current;
      return map ? { time: Math.round(map.timeOfX(x)), price: map.priceOfY(y) } : null;
    };
    /** Adds the drawing being placed, unless it has no size (two clicks on one spot). */
    const commitPending = () => {
      const pending = pendingRef.current;
      pendingRef.current = null;
      const map = mapRef.current;
      const { drawings: list, onDrawingsChange: change } = dataRef.current;
      schedule();
      if (!pending || !map || !list || !change) return;
      const [a, b] = pending.drawing.points;
      // A range profile is a span of time: only its width counts.
      if (b && pending.drawing.kind === "profile" ? Math.abs(map.xOfTime(a.time) - map.xOfTime(b.time)) < 4 : b && Math.hypot(map.xOfTime(a.time) - map.xOfTime(b.time), map.yOfPrice(a.price) - map.yOfPrice(b.price)) < 4) return;
      change([...list, pending.drawing]);
      setTool("cursor");
      selectDrawing(pending.drawing.id);
    };

    // The other charts draw this pointer: its time over the plot, panes and time axis, and its
    // price over the plot.
    let published = false;
    const publishPointer = (x: number | null, y: number | null) => {
      const { crosshair: link, chartId: source, market: name } = dataRef.current;
      if (!link) return;
      const zone = x === null || y === null ? null : zoneAt(x, y);
      const point = zone === "plot" || zone === "pane" || zone === "time-axis" ? chartPoint(x as number, y as number) : null;
      if (!point && !published) return;
      published = point !== null;
      link.publish({ source, point: point && { time: point.time, price: zone === "plot" ? point.price : Number.NaN, market: name } });
    };

    let drag: { x: number; y: number; zone: Zone } | null = null;
    let pressedAt: { x: number; y: number } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const { drawings: list, onDrawingsChange: change } = dataRef.current;
      const point = chartPoint(x, y);
      if (zoneAt(x, y) === "plot" && list && change && point && mapRef.current) {
        const activeTool = toolRef.current;
        const pending = pendingRef.current;
        let grabbed = false;
        if (pending) {
          pending.drawing.points[pending.drawing.points.length - 1] = point;
          pending.second = true;
          grabbed = true;
        } else if (activeTool !== "cursor") {
          const kind: DrawingKind = activeTool;
          pendingRef.current = { drawing: { id: newDrawingId(), kind, points: kind === "hline" ? [point] : [point, { ...point }] }, downX: event.clientX, downY: event.clientY, second: false };
          grabbed = true;
        } else {
          const hit = hitDrawing(list, mapRef.current, x, y, selectedDrawingRef.current);
          if (hit) {
            selectDrawing(hit.drawing.id);
            editRef.current = { original: hit.drawing, current: hit.drawing, part: hit.part, from: point, moved: false };
            canvas.style.cursor = "grabbing";
            grabbed = true;
          } else if (selectedDrawingRef.current) {
            selectDrawing(null);
          }
        }
        if (grabbed) {
          canvas.setPointerCapture(event.pointerId);
          canvas.focus({ preventScroll: true });
          schedule();
          return;
        }
      }
      drag = { x: event.clientX, y: event.clientY, zone: zoneAt(x, y) };
      pressedAt = { x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
      canvas.style.cursor = drag.zone === "price-axis" ? "ns-resize" : drag.zone === "time-axis" ? "ew-resize" : "grabbing";
      canvas.focus({ preventScroll: true });
    };
    // Tooltips for the regions around the price plot (the plot has its own crosshair tooltip).
    const regionHelp = (x: number, y: number): Help | null => {
      const { plotWidth, plotHeight, width, bookWidth } = layout();
      const { panes: paneKinds, statsTable: stats, showProfile: profileOn } = dataRef.current;
      if (y < plotHeight) {
        if (x < plotWidth) return null;
        if (x >= width - PRICE_AXIS_WIDTH) return HELP.priceAxis;
        if (x < plotWidth + bookWidth) return HELP.liveBook;
        return profileOn ? HELP.sessionProfile : null;
      }
      if (y < plotHeight + TIME_AXIS_HEIGHT) return x < plotWidth ? HELP.timeAxis : null;
      // Panes and the stats table: on their labels only, so reading the bars is not covered.
      if (x < plotWidth) return null;
      const paneIndex = Math.floor((y - plotHeight - TIME_AXIS_HEIGHT) / PANE_HEIGHT);
      if (paneIndex < paneKinds.length) return HELP[paneKinds[paneIndex]];
      if (!stats) return null;
      const row = Math.floor((y - plotHeight - TIME_AXIS_HEIGHT - paneKinds.length * PANE_HEIGHT) / SUMMARY_ROW_HEIGHT);
      return [HELP.statVolume, HELP.statDelta, HELP.statDeltaPct, HELP.statTrades, HELP.statSignals][row] ?? null;
    };
    const setRegionTip = (help: Help | null) => {
      if (help) {
        canvas.dataset.tipTitle = help[0];
        canvas.dataset.tip = help[1];
      } else {
        delete canvas.dataset.tipTitle;
        delete canvas.dataset.tip;
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointerRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      publishPointer(pointerRef.current.x, pointerRef.current.y);
      const pending = pendingRef.current;
      const edit = editRef.current;
      if (pending || edit) {
        const point = chartPoint(pointerRef.current.x, pointerRef.current.y);
        if (point && pending) pending.drawing.points[pending.drawing.points.length - 1] = point;
        if (point && edit) {
          edit.current = moveDrawing(edit.original, edit.part, edit.from, point);
          edit.moved = true;
        }
        schedule();
        return;
      }
      if (drag) {
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (drag.zone === "price-axis") zoomRows(Math.exp(-dy * 0.01));
        else if (drag.zone === "time-axis") zoomColumns(Math.exp(dx * 0.01));
        else if (drag.zone === "plot") panBy(dx, dy);
        else if (drag.zone === "pane") panBy(dx, 0);
        drag = { ...drag, x: event.clientX, y: event.clientY };
      } else {
        const { x, y } = pointerRef.current;
        const zone = zoneAt(x, y);
        const over = [...markerBoxesRef.current, ...edgeChipsRef.current].some((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
        const list = dataRef.current.drawings;
        const onDrawing = zone === "plot" && toolRef.current === "cursor" && list?.length && mapRef.current ? hitDrawing(list, mapRef.current, x, y, selectedDrawingRef.current) : null;
        canvas.style.cursor = onDrawing ? (onDrawing.part === "body" ? "move" : "grab") : over ? "pointer" : zone === "price-axis" ? "ns-resize" : zone === "time-axis" ? "ew-resize" : zone === "side" ? "default" : "crosshair";
        setRegionTip(regionHelp(x, y));
        schedule();
      }
    };
    const endDrag = (event: PointerEvent) => {
      const pending = pendingRef.current;
      const edit = editRef.current;
      if (pending || edit) {
        if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
        canvas.style.cursor = "crosshair";
        if (pending) {
          // A horizontal line is one click; a trend line or box is a drag, or a second click.
          const dragged = Math.hypot(event.clientX - pending.downX, event.clientY - pending.downY) >= 4;
          if (event.type === "pointercancel") pendingRef.current = null;
          else if (pending.drawing.kind === "hline" || dragged || pending.second) commitPending();
        } else if (edit) {
          editRef.current = null;
          const { drawings: list, onDrawingsChange: change } = dataRef.current;
          if (edit.moved && event.type === "pointerup" && list && change) change(list.map((drawing) => (drawing.id === edit.original.id ? edit.current : drawing)));
        }
        schedule();
        return;
      }
      drag = null;
      // A press that did not move is a click: select the marker under it (or clear).
      if (event.type === "pointerup" && pressedAt && Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y) < 4) {
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const inside = (box: { left: number; top: number; right: number; bottom: number }) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
        const chip = edgeChipsRef.current.find(inside);
        if (chip) {
          // Jump to the nearest hidden signal and select it.
          const candles = dataRef.current.indexed;
          const viewport = viewportRef.current;
          const plot = rect.width - sideWidth(dataRef.current.showBook, dataRef.current.showProfile);
          const index = Math.round((Date.parse(chip.signal.time) - candles[0].time.getTime()) / (dataRef.current.intervalSeconds * 1000));
          viewport.offsetX = Math.max(-plot / 2, (candles.length - index) * viewport.columnWidth - viewport.columnWidth / 2 - plot / 2);
          viewport.centerIndex = Number(chip.signal.price) / dataRef.current.step;
          setFollow(false);
          dataRef.current.onSelectSignal?.(chip.signal);
          schedule();
        } else if (zoneAt(x, y) === "plot") {
          const hit = [...markerBoxesRef.current].reverse().find(inside);
          dataRef.current.onSelectSignal?.(hit?.signal ?? null);
        }
      }
      pressedAt = null;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      canvas.style.cursor = "crosshair";
    };
    const onPointerLeave = () => {
      pointerRef.current = null;
      publishPointer(null, null);
      setRegionTip(null);
      schedule();
    };
    const onContextMenu = (event: MouseEvent) => {
      const handler = dataRef.current.onPriceMenu;
      const viewport = viewportRef.current;
      const rect = canvas.getBoundingClientRect();
      const { plotHeight } = layout();
      const y = event.clientY - rect.top;
      if (!handler || viewport.centerIndex === null || y > plotHeight) return;
      event.preventDefault();
      handler((viewport.centerIndex + (plotHeight / 2 - y) / viewport.rowHeight) * dataRef.current.step, event.clientX, event.clientY);
    };
    /** Back to the live edge at the default zoom, following price. */
    const reset = () => {
      const viewport = viewportRef.current;
      viewport.offsetX = 0;
      viewport.rowHeight = ROW_HEIGHT.initial;
      viewport.columnWidth = COLUMN_WIDTH.initial[dataRef.current.view];
      setFollow(true);
      schedule();
    };
    const onDoubleClick = (event: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const zone = zoneAt(event.clientX - rect.left, event.clientY - rect.top);
      const list = dataRef.current.drawings;
      if (toolRef.current !== "cursor" || (zone === "plot" && list?.length && mapRef.current && hitDrawing(list, mapRef.current, event.clientX - rect.left, event.clientY - rect.top))) return;
      if (zone === "price-axis") {
        viewportRef.current.rowHeight = ROW_HEIGHT.initial;
        setFollow(true);
        schedule();
      } else if (zone === "time-axis") {
        viewportRef.current.columnWidth = COLUMN_WIDTH.initial[dataRef.current.view];
        viewportRef.current.offsetX = 0;
        schedule();
      } else {
        reset();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const { plotWidth } = layout();
      const handled = (() => {
        switch (event.key) {
          case "ArrowLeft": panBy(viewportRef.current.columnWidth * (event.shiftKey ? 10 : 1), 0); return true;
          case "ArrowRight": panBy(-viewportRef.current.columnWidth * (event.shiftKey ? 10 : 1), 0); return true;
          case "ArrowUp": panBy(0, viewportRef.current.rowHeight * (event.shiftKey ? 10 : 2)); return true;
          case "ArrowDown": panBy(0, -viewportRef.current.rowHeight * (event.shiftKey ? 10 : 2)); return true;
          case "+": case "=": if (event.shiftKey && event.key === "+") zoomRows(1.2); else zoomColumns(1.2, plotWidth / 2); return true;
          case "-": case "_": if (event.shiftKey) zoomRows(1 / 1.2); else zoomColumns(1 / 1.2, plotWidth / 2); return true;
          case "Home": case "End": case "Escape": reset(); return true;
          default: return false;
        }
      })();
      if (handled) event.preventDefault();
    };

    // Drawing keys: ⌥/Alt+H, T, B, P pick a tool; Esc cancels the tool or the selection before it
    // resets the view; Delete or Backspace removes the selected drawing.
    const onDrawingKey = (event: KeyboardEvent) => {
      // Only the chart that edits drawings (a second chart shows them read-only).
      if (!dataRef.current.onDrawingsChange || event.metaKey || event.ctrlKey || typingInto(event.target) || document.querySelector("[aria-modal='true']")) return;
      const ready = dataRef.current.drawings !== null;
      const tools: Record<string, DrawingKind> = { KeyH: "hline", KeyT: "trend", KeyB: "box", KeyP: "profile" };
      let handled = true;
      if (event.altKey && tools[event.code] && ready) setTool(toolRef.current === tools[event.code] ? "cursor" : tools[event.code]);
      else if (event.key === "Escape" && (pendingRef.current || toolRef.current !== "cursor")) setTool("cursor");
      else if (event.key === "Escape" && selectedDrawingRef.current) selectDrawing(null);
      else if ((event.key === "Delete" || event.key === "Backspace") && selectedDrawingRef.current && !event.altKey) removeDrawing(selectedDrawingRef.current);
      else handled = false;
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const controls = { zoomRows, zoomColumns, follow: reset };
    controlsRef.current = controls;

    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("pointerleave", onPointerLeave);
    canvas.addEventListener("dblclick", onDoubleClick);
    canvas.addEventListener("contextmenu", onContextMenu);
    canvas.addEventListener("keydown", onKeyDown);
    window.addEventListener("keydown", onDrawingKey, true);
    const observer = new ResizeObserver((entries) => {
      const size = entries[entries.length - 1]?.borderBoxSize?.[0];
      box = size ? { width: size.inlineSize, height: size.blockSize } : null;
      schedule();
    });
    observer.observe(canvas);
    schedule();

    return () => {
      observer.disconnect();
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", endDrag);
      canvas.removeEventListener("pointercancel", endDrag);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("dblclick", onDoubleClick);
      canvas.removeEventListener("contextmenu", onContextMenu);
      canvas.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", onDrawingKey, true);
      if (frame) window.cancelAnimationFrame(frame);
      scheduleRef.current = () => undefined;
      controlsRef.current = null;
    };
  }, []);


  const drawingCount = drawings?.length ?? 0;
  const full = drawingCount >= MAX_DRAWINGS;
  return (
    <div className="chart-wrap">
      <canvas ref={canvasRef} className={`chart${tool !== "cursor" ? " drawing" : ""}`} tabIndex={0} aria-label={chartView === "liquidity" ? "Liquidity map chart" : `${view} footprint chart`} data-tip-follow="" />
      {onDrawingsChange && <div className="draw-tools" role="toolbar" aria-label="Drawing tools" aria-orientation="vertical">
        {DRAW_TOOLS.map(([value, title, help, icon]) => (
          <button
            key={value}
            type="button"
            aria-label={title}
            aria-pressed={tool === value}
            className={tool === value ? "active" : ""}
            disabled={value !== "cursor" && (!drawingsReady || full)}
            onClick={() => setTool(tool === value ? "cursor" : value)}
            data-tip-title={title}
            data-tip={value !== "cursor" && full ? `${help} This market has the maximum of ${MAX_DRAWINGS} drawings; remove some first.` : help}
          >
            {icon}
          </button>
        ))}
        <i className="draw-sep" aria-hidden="true" />
        <button
          type="button"
          aria-label="Delete the selected drawing"
          disabled={!selectedDrawing}
          onClick={() => selectedDrawing && removeDrawing(selectedDrawing)}
          data-tip-title="Delete drawing"
          data-tip="Remove the selected drawing (Delete or Backspace). Click a line or a box edge to select it."
        >
          {ICONS.trash}
        </button>
        <button
          type="button"
          aria-label={confirmClear ? `Confirm: remove all ${drawingCount} drawings` : "Remove all drawings on this market"}
          className={confirmClear ? "confirm" : ""}
          disabled={!drawingCount}
          onClick={() => {
            if (!confirmClear) {
              setConfirmClear(true);
              return;
            }
            setConfirmClear(false);
            selectDrawing(null);
            onDrawingsChange?.([]);
          }}
          data-tip-title="Remove all drawings"
          data-tip={`Remove all ${drawingCount} drawing${drawingCount === 1 ? "" : "s"} on this market. Click twice to confirm.`}
        >
          {confirmClear ? `Clear ${drawingCount}?` : ICONS.clear}
        </button>
      </div>}
      {!following && (
        <button type="button" className="chart-live" onClick={() => controlsRef.current?.follow()} data-tip-title="Back to latest" data-tip="Return to the latest bar at the default zoom (double-click the chart or press Esc).">
          ⤓ Latest
        </button>
      )}
      <p className="chart-help">
        Drag: pan · Wheel: zoom time · ⌘/Ctrl+wheel or pinch: zoom price · Drag axes to scale · Double-click: reset · ←→↑↓ +/− keys · Right-click: price alert · ⌥/Alt+H, T, B, P: draw
      </p>
    </div>
  );
}
