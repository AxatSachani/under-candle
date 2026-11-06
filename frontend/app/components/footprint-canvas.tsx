"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { LEVEL_KINDS, SIGNAL_LABELS, bookRows, signalKey, formatQuantity, indexBars, indexProfile, mergeGapsForDisplay, percentile, wallThreshold, type IndexedHeatmap } from "./footprint-data";
import type { BookSnapshot, FeedGap, FootprintBar, FootprintView, LargeOrder, OrderFlowSignal, SessionProfile } from "./footprint-types";

// Layout, in CSS pixels. The canvas backing store is always viewport-sized
// (width × height × DPR ≤ 2), never proportional to the number of price levels.
const PRICE_AXIS_WIDTH = 78;
const PROFILE_WIDTH = 118;
// Latest order book snapshot, drawn between the candles and the session profile.
const LIVE_BOOK_WIDTH = 72;
const TIME_AXIS_HEIGHT = 22;
const SUMMARY_ROW_HEIGHT = 17;
const SUMMARY_LABELS = ["Volume", "Delta", "Session CVD", "Trades", "Signals"] as const;
const SIGNAL_COLORS = { bullish: "#14a86e", bearish: "#e0435a" } as const;
// How many of the newest level signals draw a level line (older ones only keep their marker).
const MAX_LEVEL_LINES = 12;
const CVD_PANE_HEIGHT = 76;
const CANDLE_STRIP_WIDTH = 9;
const MAX_DPR = 2;
const ROW_HEIGHT = { min: 2, max: 34, initial: 18 };
const COLUMN_WIDTH = { min: 34, max: 280, initial: { cluster: 124, hybrid: 96 } };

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

const formatSigned = (value: number): string => (value > 0 ? `+${formatQuantity(value)}` : formatQuantity(value));

const rgba = (rgb: readonly [number, number, number], alpha: number) => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;

// Resting-liquidity colour scales: bids cool (blue → white), asks warm (orange → white).
// Intensity is relative to a percentile of the visible cells (the contrast control), so a
// single very large order does not wash out everything else.
type Stop = [at: number, rgb: [number, number, number], alpha: number];
const BID_STOPS: Stop[] = [
  [0, [16, 44, 110], 0.22],
  [0.45, [28, 110, 245], 0.62],
  [0.8, [90, 190, 255], 0.86],
  [1, [225, 245, 255], 0.96],
];
const ASK_STOPS: Stop[] = [
  [0, [96, 38, 12], 0.22],
  [0.45, [230, 110, 25], 0.62],
  [0.8, [255, 175, 60], 0.86],
  [1, [255, 245, 210], 0.96],
];

function scaleColor(stops: Stop[], share: number): string {
  const t = clamp(share, 0, 1);
  for (let index = 1; index < stops.length; index += 1) {
    const [end, endRgb, endAlpha] = stops[index];
    if (t <= end) {
      const [start, startRgb, startAlpha] = stops[index - 1];
      const f = (t - start) / (end - start);
      const mix = (a: number, b: number) => Math.round(a + (b - a) * f);
      return `rgba(${mix(startRgb[0], endRgb[0])}, ${mix(startRgb[1], endRgb[1])}, ${mix(startRgb[2], endRgb[2])}, ${(startAlpha + (endAlpha - startAlpha) * f).toFixed(3)})`;
    }
  }
  const [, rgb, alpha] = stops[stops.length - 1];
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

export const liquidityColor = (side: "bid" | "ask", share: number) => scaleColor(side === "bid" ? BID_STOPS : ASK_STOPS, share);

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
}: {
  bars: FootprintBar[];
  view: FootprintView;
  step: number;
  profile: SessionProfile | undefined;
  /** Resting liquidity per time slice; null hides the overlay. */
  heatmap?: IndexedHeatmap | null;
  /** Percentile (0.5–1) of visible heatmap cells that maps to full intensity. */
  heatmapContrast?: number;
  /** Latest order book snapshot for the live-book strip. */
  book?: BookSnapshot | null;
  /** Price of the latest streamed trade; preferred over the polled candle close when present. */
  livePrice?: number | null;
  /** Large aggressive orders to mark as bubbles. */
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
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<Viewport>({
    rowHeight: ROW_HEIGHT.initial,
    columnWidth: COLUMN_WIDTH.initial[view],
    centerIndex: null,
    offsetX: 0,
    follow: true,
  });
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  // Hit boxes of the markers drawn in the last frame, for hover and click.
  const markerBoxesRef = useRef<{ left: number; top: number; right: number; bottom: number; signal: OrderFlowSignal }[]>([]);
  // "◀ n signals" chips for signals outside the visible candles; a click jumps to the nearest.
  const edgeChipsRef = useRef<{ left: number; top: number; right: number; bottom: number; signal: OrderFlowSignal }[]>([]);
  const scheduleRef = useRef<() => void>(() => undefined);
  const controlsRef = useRef<{ zoomRows: (factor: number) => void; zoomColumns: (factor: number) => void; follow: () => void } | null>(null);
  const [following, setFollowing] = useState(true);

  const indexed = useMemo(() => indexBars(bars, step), [bars, step]);
  const indexedProfile = useMemo(() => indexProfile(profile, step), [profile, step]);
  const displayGaps = useMemo(() => mergeGapsForDisplay(gaps), [gaps]);
  const lastPrice = useMemo(() => {
    if (livePrice !== null && Number.isFinite(livePrice)) return livePrice;
    for (let index = indexed.length - 1; index >= 0; index -= 1) {
      if (indexed[index].close !== null) return indexed[index].close;
    }
    return null;
  }, [indexed, livePrice]);

  const dataRef = useRef({ indexed, indexedProfile, lastPrice, view, step, heatmap, heatmapContrast, book, largeOrders, gaps: displayGaps, intervalSeconds, signals, focus, selectedKey, onSelectSignal, alertLevels, onPriceMenu });
  dataRef.current = { indexed, indexedProfile, lastPrice, view, step, heatmap, heatmapContrast, book, largeOrders, gaps: displayGaps, intervalSeconds, signals, focus, selectedKey, onSelectSignal, alertLevels, onPriceMenu };

  // A different aggregation means a different row index space; re-centre on price.
  useEffect(() => {
    viewportRef.current.centerIndex = null;
    viewportRef.current.follow = true;
    setFollowing(true);
  }, [step]);

  useEffect(() => {
    viewportRef.current.columnWidth = COLUMN_WIDTH.initial[view];
    scheduleRef.current();
  }, [view]);

  useEffect(() => {
    scheduleRef.current();
  }, [indexed, indexedProfile, lastPrice, heatmap, heatmapContrast, book, largeOrders, displayGaps, signals, selectedKey, alertLevels]);

  // Centre on a signal picked from the list (or linked from research); stop following the
  // live price. Re-applied once bars arrive, since a linked focus is set before they load.
  const hasBars = indexed.length > 0;
  useEffect(() => {
    if (!focus) return;
    const canvas = canvasRef.current;
    const candles = dataRef.current.indexed;
    if (!canvas || !candles.length) return;
    const viewport = viewportRef.current;
    const width = canvas.getBoundingClientRect().width - PRICE_AXIS_WIDTH - PROFILE_WIDTH - LIVE_BOOK_WIDTH;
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

    const layout = () => {
      const rect = canvas.getBoundingClientRect();
      const plotWidth = Math.max(1, rect.width - PRICE_AXIS_WIDTH - PROFILE_WIDTH - LIVE_BOOK_WIDTH);
      const plotHeight = Math.max(1, rect.height - CVD_PANE_HEIGHT - TIME_AXIS_HEIGHT - SUMMARY_LABELS.length * SUMMARY_ROW_HEIGHT);
      return { width: rect.width, height: rect.height, plotWidth, plotHeight };
    };

    const draw = () => {
      frame = 0;
      const { width, height, plotWidth, plotHeight } = layout();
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

      const { indexed: candles, indexedProfile: sessionProfile, lastPrice: last, view: mode, step: priceStep, heatmap: liquidity, heatmapContrast: contrast, book: liveBook, largeOrders: bigOrders, gaps: outages, intervalSeconds: barSeconds, signals: marks, selectedKey: selected, alertLevels: alerts } = dataRef.current;
      const viewport = viewportRef.current;
      const hasTrades = candles.some((candle) => candle.rows.size > 0);
      if (!hasTrades) {
        context.fillStyle = COLORS.axisText;
        context.font = "13px Inter, system-ui, sans-serif";
        context.textAlign = "left";
        context.textBaseline = "top";
        context.fillText("No executed trades in this time window yet.", 18, 18);
        return;
      }

      if (viewport.follow && last !== null) viewport.centerIndex = last / priceStep;
      if (viewport.centerIndex === null) {
        const anchor = [...candles].reverse().find((candle) => candle.close !== null);
        viewport.centerIndex = (anchor?.close ?? 0) / priceStep;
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
      const bubbleRadius = (quantity: number) => clamp(3 + Math.sqrt(quantity) * 5, 4, 24);
      const firstCandle = clamp(Math.floor(count - (plotWidth + viewport.offsetX) / columnWidth), 0, count);
      const lastCandle = clamp(Math.ceil(count - viewport.offsetX / columnWidth), 0, count);
      const fontSize = clamp(Math.floor(rowHeight * 0.62), 8, 12);
      const showNumbers = rowHeight >= 11;

      // ---- Plot: price grid, cells, candles --------------------------------
      context.save();
      // Dark outline keeps numbers legible over bright heatmap cells.
      const outline = (text: string, x: number, y: number, maxWidth: number) => {
        context.strokeStyle = "rgba(4, 8, 14, 0.85)";
        context.lineWidth = 3;
        context.lineJoin = "round";
        context.strokeText(text, x, y, maxWidth);
        context.lineWidth = 1;
      };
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

      if (liquidity) {
        const visible: number[] = [];
        for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
          const slices = liquidity.candles.get(candles[candleIndex].time.getTime());
          if (!slices) continue;
          for (const slice of slices) {
            for (let index = bottomIndex; index <= topIndex; index += 1) {
              const cell = slice.get(index);
              if (cell) visible.push(Math.max(cell.bid, cell.ask));
            }
          }
        }
        const fullIntensity = percentile(visible, contrast);
        if (fullIntensity > 0) {
          for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
            const slices = liquidity.candles.get(candles[candleIndex].time.getTime());
            if (!slices) continue;
            const x = xOfCandle(candleIndex);
            const sliceWidth = columnWidth / liquidity.slicesPerCandle;
            slices.forEach((slice, sliceIndex) => {
              for (let index = bottomIndex; index <= topIndex; index += 1) {
                const cell = slice.get(index);
                if (!cell) continue;
                const side = cell.bid >= cell.ask ? "bid" : "ask";
                context.fillStyle = liquidityColor(side, Math.pow(Math.max(cell.bid, cell.ask) / fullIntensity, 0.6));
                context.fillRect(x + sliceIndex * sliceWidth, rowTop(index), Math.ceil(sliceWidth), rowHeight);
              }
            });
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

      for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
        const candle = candles[candleIndex];
        const x = xOfCandle(candleIndex);
        const cellsX = x + CANDLE_STRIP_WIDTH + 2;
        const cellsWidth = Math.max(4, columnWidth - CANDLE_STRIP_WIDTH - 5);
        const half = cellsWidth / 2;

        if (mode === "hybrid" && candle.vahIndex !== null && candle.valIndex !== null) {
          const top = rowTop(candle.vahIndex);
          const bottom = rowTop(candle.valIndex) + rowHeight;
          context.fillStyle = COLORS.valueArea;
          context.fillRect(cellsX, top, cellsWidth, bottom - top);
        }

        for (let index = bottomIndex; index <= topIndex; index += 1) {
          const row = candle.rows.get(index);
          if (!row) continue;
          const y = rowTop(index);
          const cellHeight = Math.max(1, rowHeight - 1);
          const flags = row.source;

          if (mode === "cluster") {
            const bidShare = candle.maxSide ? row.bid / candle.maxSide : 0;
            const askShare = candle.maxSide ? row.ask / candle.maxSide : 0;
            // In heatmap mode the cells are not shaded, so resting liquidity is the background;
            // traded size is still readable from the numbers.
            if (!liquidity) {
              context.fillStyle = rgba(COLORS.bid, 0.06 + bidShare * 0.62);
              context.fillRect(cellsX, y + 0.5, half - 0.5, cellHeight);
              context.fillStyle = rgba(COLORS.ask, 0.06 + askShare * 0.62);
              context.fillRect(cellsX + half + 0.5, y + 0.5, half - 0.5, cellHeight);
            }
            if (showNumbers && half >= 20) {
              const textY = y + rowHeight / 2;
              context.textBaseline = "middle";
              context.font = `${flags.sell_imbalance ? 700 : 500} ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
              context.textAlign = "right";
              context.fillStyle = flags.sell_imbalance ? COLORS.bidStrong : row.bid === 0 ? COLORS.dimText : COLORS.text;
              if (liquidity) outline(formatQuantity(row.bid), cellsX + half - 4, textY, half - 6);
              context.fillText(formatQuantity(row.bid), cellsX + half - 4, textY, half - 6);
              context.font = `${flags.buy_imbalance ? 700 : 500} ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
              context.textAlign = "left";
              context.fillStyle = flags.buy_imbalance ? COLORS.askStrong : row.ask === 0 ? COLORS.dimText : COLORS.text;
              if (liquidity) outline(formatQuantity(row.ask), cellsX + half + 4, textY, half - 6);
              context.fillText(formatQuantity(row.ask), cellsX + half + 4, textY, half - 6);
            }
          } else {
            const share = candle.maxVolume ? row.volume / candle.maxVolume : 0;
            const barWidth = cellsWidth * share;
            const bidWidth = row.volume ? barWidth * (row.bid / row.volume) : 0;
            // Over the heatmap the bars are thinner so the liquidity behind them stays visible.
            const inset = Math.max(1, rowHeight * (liquidity ? 0.3 : 0.12));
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
              if (liquidity) outline(formatSigned(row.delta), cellsX + cellsWidth - 3, y + rowHeight / 2, cellsWidth * 0.55);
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
          const centerX = x + 2 + CANDLE_STRIP_WIDTH / 2;
          context.strokeStyle = up ? rgba(COLORS.ask, 0.9) : rgba(COLORS.bid, 0.9);
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(Math.round(centerX) + 0.5, yOfPrice(candle.high));
          context.lineTo(Math.round(centerX) + 0.5, yOfPrice(candle.low));
          context.stroke();
          const bodyTop = yOfPrice(Math.max(candle.open, candle.close));
          const bodyBottom = yOfPrice(Math.min(candle.open, candle.close));
          context.fillStyle = up ? rgba(COLORS.ask, 0.9) : rgba(COLORS.bid, 0.9);
          context.fillRect(x + 3, bodyTop, CANDLE_STRIP_WIDTH - 2, Math.max(1.5, bodyBottom - bodyTop));
        }

        context.strokeStyle = COLORS.separator;
        context.lineWidth = 1;
        context.beginPath();
        context.moveTo(Math.round(x + columnWidth) - 0.5, 0);
        context.lineTo(Math.round(x + columnWidth) - 0.5, plotHeight);
        context.stroke();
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
        context.fillStyle = buy ? "rgba(22, 199, 132, 0.42)" : "rgba(239, 68, 88, 0.42)";
        context.fill();
        context.lineWidth = 1.5;
        context.strokeStyle = buy ? COLORS.askStrong : COLORS.bidStrong;
        context.stroke();
        if (radius >= 10) {
          context.fillStyle = "#ffffff";
          context.font = "700 9px ui-monospace, SFMono-Regular, Menlo, monospace";
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(formatQuantity(quantity), x, y, radius * 2 - 2);
        }
      }
      context.lineWidth = 1;

      // ---- Order-flow signals -------------------------------------------------
      // Markers sit outside the candle (bullish below its low, bearish above its high) so they
      // never cover footprint numbers; the exact row is outlined inside the candle, and level
      // signals extend a dashed line right until price trades back through the level.
      const intervalMs = barSeconds * 1000;
      const candleOf = (signal: OrderFlowSignal) => Math.round((Date.parse(signal.time) - firstTime) / intervalMs);
      const levelSignals = marks.filter((signal) => LEVEL_KINDS.includes(signal.kind)).slice(0, MAX_LEVEL_LINES);
      const boxes: typeof markerBoxesRef.current = [];
      const emphasis = (signal: OrderFlowSignal) => (!selected ? 1 : signalKey(signal) === selected ? 1 : 0.3);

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
        const y = Math.round(yOfPrice(level)) + 0.5;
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

        // Where in the candle: outline the level row or the zone.
        const low = Number(signal.zone_low ?? signal.price);
        const high = Number(signal.zone_high ?? signal.price);
        const zoneTop = yOfPrice(Math.max(low, high)) - rowHeight / 2;
        const zoneBottom = yOfPrice(Math.min(low, high)) + rowHeight / 2;
        context.globalAlpha = alpha;
        context.strokeStyle = SIGNAL_COLORS[signal.direction];
        context.lineWidth = isSelected ? 2.5 : 1.75;
        context.strokeRect(cellsX - 1, zoneTop, cellsWidth + 2, Math.max(rowHeight, zoneBottom - zoneTop));

        // Marker: arrow-shaped pill outside the candle, stacked when several share a side.
        const stackKey = `${index}|${signal.direction}`;
        const depth = stacks.get(stackKey) ?? 0;
        stacks.set(stackKey, depth + 1);
        const name = SIGNAL_LABELS[signal.kind];
        const text = `${bullish ? "▲" : "▼"} ${columnWidth >= 92 ? name.name : name.letter}`;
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
      context.fillStyle = "#0b1119";
      context.fillRect(bookX, 0, LIVE_BOOK_WIDTH, plotHeight);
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
        context.rect(bookX, 0, LIVE_BOOK_WIDTH, plotHeight);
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
            const inner = LIVE_BOOK_WIDTH - 8;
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
              const textX = side === "bid" ? bookX + 6 : bookX + LIVE_BOOK_WIDTH - 6;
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

      // ---- Session volume profile -----------------------------------------
      const profileX = plotWidth + LIVE_BOOK_WIDTH;
      context.fillStyle = COLORS.profileBackground;
      context.fillRect(profileX, 0, PROFILE_WIDTH, plotHeight);
      if (sessionProfile && sessionProfile.maxVolume > 0) {
        context.save();
        context.beginPath();
        context.rect(profileX, 0, PROFILE_WIDTH, plotHeight);
        context.clip();
        for (let index = bottomIndex; index <= topIndex; index += 1) {
          const row = sessionProfile.rows.get(index);
          if (!row) continue;
          const y = rowTop(index);
          const inValueArea =
            sessionProfile.vahIndex !== null && sessionProfile.valIndex !== null && index <= sessionProfile.vahIndex && index >= sessionProfile.valIndex;
          const alpha = inValueArea ? 0.75 : 0.35;
          const full = (PROFILE_WIDTH - 10) * (row.volume / sessionProfile.maxVolume);
          const bidWidth = row.volume ? full * (row.bid / row.volume) : 0;
          const barHeight = Math.max(1, rowHeight - 2);
          context.fillStyle = rgba(COLORS.bid, alpha);
          context.fillRect(profileX + 4, y + 1, bidWidth, barHeight);
          context.fillStyle = rgba(COLORS.ask, alpha);
          context.fillRect(profileX + 4 + bidWidth, y + 1, full - bidWidth, barHeight);
          if (index === sessionProfile.pocIndex) {
            context.strokeStyle = COLORS.poc;
            context.lineWidth = 1.25;
            context.strokeRect(profileX + 3.5, y + 0.5, PROFILE_WIDTH - 8, Math.max(1, rowHeight - 1));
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
          context.lineTo(profileX + PROFILE_WIDTH, Math.round(y) + 0.5);
          context.stroke();
          context.setLineDash([]);
          context.fillStyle = COLORS.poc;
          context.font = "9px ui-monospace, monospace";
          context.textAlign = "right";
          context.textBaseline = label === "VAH" ? "bottom" : "top";
          context.fillText(label, profileX + PROFILE_WIDTH - 4, y + (label === "VAH" ? -1 : 1));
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

      // ---- Price axis ---------------------------------------------------------
      const axisX = plotWidth + LIVE_BOOK_WIDTH + PROFILE_WIDTH;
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
        context.fillText(new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(last), width - 6, y);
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

      // ---- Session CVD pane -------------------------------------------------
      const cvdTop = plotHeight;
      const cvdBottom = plotHeight + CVD_PANE_HEIGHT;
      context.fillStyle = COLORS.background;
      context.fillRect(0, cvdTop, width, CVD_PANE_HEIGHT);
      context.strokeStyle = COLORS.separator;
      context.beginPath();
      context.moveTo(0, cvdTop + 0.5);
      context.lineTo(width, cvdTop + 0.5);
      context.stroke();
      // Scale to the visible candles so the shape of the CVD is readable; zero is drawn only when in range.
      let cvdLow = Infinity;
      let cvdHigh = -Infinity;
      for (let index = firstCandle; index < lastCandle; index += 1) {
        cvdLow = Math.min(cvdLow, candles[index].cvd);
        cvdHigh = Math.max(cvdHigh, candles[index].cvd);
      }
      if (!Number.isFinite(cvdLow)) {
        cvdLow = 0;
        cvdHigh = 0;
      }
      const cvdRange = cvdHigh - cvdLow || 1;
      const yOfCvd = (value: number) => cvdBottom - 8 - ((value - cvdLow) / cvdRange) * (CVD_PANE_HEIGHT - 18);
      context.save();
      context.beginPath();
      context.rect(0, cvdTop, plotWidth, CVD_PANE_HEIGHT);
      context.clip();
      if (cvdLow <= 0 && cvdHigh >= 0) {
        context.strokeStyle = "rgba(148, 163, 184, 0.25)";
        context.setLineDash([2, 3]);
        context.beginPath();
        context.moveTo(0, Math.round(yOfCvd(0)) + 0.5);
        context.lineTo(plotWidth, Math.round(yOfCvd(0)) + 0.5);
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
        context.moveTo(xOfCandle(index - 1) + columnWidth / 2, yOfCvd(previous.cvd));
        context.lineTo(xOfCandle(index) + columnWidth / 2, yOfCvd(current.cvd));
        context.stroke();
      }
      for (let index = firstCandle; index < lastCandle; index += 1) {
        const candle = candles[index];
        context.fillStyle = candle.cvd >= 0 ? COLORS.askStrong : COLORS.bidStrong;
        context.fillRect(xOfCandle(index) + columnWidth / 2 - 1.5, yOfCvd(candle.cvd) - 1.5, 3, 3);
      }
      context.lineWidth = 1;
      context.restore();
      context.font = "9px Inter, system-ui, sans-serif";
      context.textAlign = "left";
      context.textBaseline = "top";
      context.fillStyle = COLORS.axisText;
      context.fillText("SESSION CVD (UTC)", plotWidth + 8, cvdTop + 5);
      context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textAlign = "right";
      context.textBaseline = "middle";
      const cvdColor = (value: number) => (value > 0 ? COLORS.askStrong : value < 0 ? COLORS.bidStrong : COLORS.axisText);
      context.fillStyle = cvdColor(cvdHigh);
      context.fillText(`max ${formatSigned(cvdHigh)}`, width - 6, yOfCvd(cvdHigh));
      context.fillStyle = cvdColor(cvdLow);
      context.fillText(`min ${formatSigned(cvdLow)}`, width - 6, yOfCvd(cvdLow));
      const latestCvd = candles[lastCandle - 1];
      if (latestCvd) {
        context.fillStyle = COLORS.text;
        context.textAlign = "left";
        context.fillText(`last ${formatSigned(latestCvd.cvd)}`, plotWidth + 8, cvdBottom - 12);
      }

      // ---- Time axis and per-candle summary --------------------------------
      const timeY = cvdBottom;
      context.fillStyle = COLORS.background;
      context.fillRect(0, timeY, plotWidth, height - timeY);
      context.strokeStyle = COLORS.separator;
      context.beginPath();
      context.moveTo(0, timeY + 0.5);
      context.lineTo(width, timeY + 0.5);
      context.moveTo(0, timeY + TIME_AXIS_HEIGHT + 0.5);
      context.lineTo(width, timeY + TIME_AXIS_HEIGHT + 0.5);
      context.stroke();

      let maxAbsDelta = 0;
      for (let index = firstCandle; index < lastCandle; index += 1) maxAbsDelta = Math.max(maxAbsDelta, Math.abs(candles[index].delta));
      const timeFormat = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", hour12: false });
      const dateFormat = new Intl.DateTimeFormat([], { day: "2-digit", month: "short" });
      const summaryY = timeY + TIME_AXIS_HEIGHT;

      context.save();
      context.beginPath();
      context.rect(0, timeY, plotWidth, height - timeY);
      context.clip();
      for (let candleIndex = firstCandle; candleIndex < lastCandle; candleIndex += 1) {
        const candle = candles[candleIndex];
        const x = xOfCandle(candleIndex);
        const centerX = x + columnWidth / 2;
        const previous = candles[candleIndex - 1];
        const newDay = !previous || previous.time.getDate() !== candle.time.getDate();
        context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillStyle = newDay ? COLORS.text : COLORS.axisText;
        const label = newDay && columnWidth >= 80 ? `${dateFormat.format(candle.time)} ${timeFormat.format(candle.time)}` : timeFormat.format(candle.time);
        if (candleIndex % Math.max(1, Math.ceil(48 / columnWidth)) === 0) context.fillText(label, centerX, timeY + TIME_AXIS_HEIGHT / 2);

        const values: [string, string][] = [
          [formatQuantity(candle.volume), COLORS.text],
          [formatSigned(candle.delta), candle.delta > 0 ? COLORS.askStrong : candle.delta < 0 ? COLORS.bidStrong : COLORS.axisText],
          [formatSigned(candle.cvd), candle.cvd > 0 ? COLORS.askStrong : candle.cvd < 0 ? COLORS.bidStrong : COLORS.axisText],
          [String(candle.bar.trades ?? 0), COLORS.axisText],
        ];
        const candleSignals = marks.filter((signal) => Math.round((Date.parse(signal.time) - firstTime) / (barSeconds * 1000)) === candleIndex);
        if (candleSignals.length) {
          // Signals row: one coloured letter per signal, always visible whatever the price scroll.
          const rowY = summaryY + 4 * SUMMARY_ROW_HEIGHT + 2;
          const chip = 13;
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
          context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        }
        if (maxAbsDelta > 0 && candle.delta !== 0) {
          context.fillStyle = rgba(candle.delta > 0 ? COLORS.ask : COLORS.bid, 0.08 + 0.32 * (Math.abs(candle.delta) / maxAbsDelta));
          context.fillRect(x + 1, summaryY + SUMMARY_ROW_HEIGHT, columnWidth - 2, SUMMARY_ROW_HEIGHT);
        }
        // Narrow candles keep the delta tint but drop text that would overlap.
        if (columnWidth >= 44) values.forEach(([text, color], row) => {
          context.fillStyle = color;
          context.fillText(candle.rows.size || row === 3 ? text : "—", centerX, summaryY + row * SUMMARY_ROW_HEIGHT + SUMMARY_ROW_HEIGHT / 2, columnWidth - 6);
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
      SUMMARY_LABELS.forEach((label, row) => {
        context.fillStyle = COLORS.axisText;
        context.fillText(label.toUpperCase(), plotWidth + 8, summaryY + row * SUMMARY_ROW_HEIGHT + SUMMARY_ROW_HEIGHT / 2);
        context.strokeStyle = COLORS.grid;
        context.beginPath();
        context.moveTo(0, Math.round(summaryY + (row + 1) * SUMMARY_ROW_HEIGHT) + 0.5);
        context.lineTo(width, Math.round(summaryY + (row + 1) * SUMMARY_ROW_HEIGHT) + 0.5);
        context.stroke();
      });

      // ---- Crosshair and tooltip ------------------------------------------
      const pointer = pointerRef.current;
      const overChip = pointer !== null && edgeChipsRef.current.some((box) => pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom);
      if (pointer && !overChip && pointer.x < plotWidth && pointer.y < plotHeight) {
        const hoveredIndex = Math.floor(center + (midY - pointer.y) / rowHeight);
        const candleIndex = Math.floor(count - (plotWidth + viewport.offsetX - pointer.x) / columnWidth);
        const rowY = rowTop(hoveredIndex);
        context.fillStyle = "rgba(226, 232, 240, 0.05)";
        context.fillRect(0, rowY, plotWidth, rowHeight);
        context.strokeStyle = COLORS.crosshair;
        context.beginPath();
        context.moveTo(Math.round(pointer.x) + 0.5, 0);
        context.lineTo(Math.round(pointer.x) + 0.5, plotHeight);
        context.stroke();
        context.fillStyle = "#334155";
        context.fillRect(axisX + 2, rowY + rowHeight / 2 - 8, PRICE_AXIS_WIDTH - 4, 16);
        context.fillStyle = "#f8fafc";
        context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textAlign = "right";
        context.textBaseline = "middle";
        context.fillText(priceFormat.format(hoveredIndex * priceStep), width - 6, rowY + rowHeight / 2);

        const restingLine = (candleTime: number, offsetInColumn: number, index: number) => {
          const slices = liquidity?.candles.get(candleTime);
          if (!liquidity || !slices) return "";
          const slice = slices[clamp(Math.floor((offsetInColumn / columnWidth) * liquidity.slicesPerCandle), 0, liquidity.slicesPerCandle - 1)];
          const cell = slice?.get(index);
          return cell ? `Resting avg  bid ${formatQuantity(cell.bid)}  ask ${formatQuantity(cell.ask)}` : "Resting avg  none in book";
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
            lines.push(`Resting ${signal.book.side} at level ${signal.book.resting_at_level} BTC (row avg ${signal.book.mean_resting_row})${signal.book.wall ? " · wall" : ""}`);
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
            `Large ${nearest.aggressor_side} ${formatQuantity(Number(nearest.quantity))} BTC @ ${nearest.vwap}`,
            `  ${time.toLocaleTimeString([], { hour12: false })}.${String(time.getMilliseconds()).padStart(3, "0")} · ${nearest.fills} fills · ${nearest.low}–${nearest.high}`,
          ];
        };
        const candle = candles[candleIndex];
        if (candle) {
          const row = candle.rows.get(hoveredIndex);
          const lines = [
            `${dateFormat.format(candle.time)} ${timeFormat.format(candle.time)}`,
            `Price  ${priceFormat.format(hoveredIndex * priceStep)} – ${priceFormat.format((hoveredIndex + 1) * priceStep)}`,
            row ? `Bid ${formatQuantity(row.bid)}  ×  Ask ${formatQuantity(row.ask)}` : "No trades at this level",
            row ? `Δ ${formatSigned(row.delta)}   Vol ${formatQuantity(row.volume)}` : "",
            candle.open !== null
              ? `O ${candle.open}  H ${candle.high}  L ${candle.low}  C ${candle.close}`
              : "No trades in candle",
            `Candle Vol ${formatQuantity(candle.volume)}  Δ ${formatSigned(candle.delta)}  CVD ${formatSigned(candle.cvd)}`,
            restingLine(candle.time.getTime(), pointer.x - xOfCandle(candleIndex), hoveredIndex),
            ...bubbleLines(),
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
      if (pointer && pointer.x < plotWidth && pointer.y >= summaryY + 4 * SUMMARY_ROW_HEIGHT && pointer.y < summaryY + 5 * SUMMARY_ROW_HEIGHT) {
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

    const zoomColumns = (factor: number) => {
      const viewport = viewportRef.current;
      viewport.columnWidth = clamp(viewport.columnWidth * factor, COLUMN_WIDTH.min, COLUMN_WIDTH.max);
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

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        zoomRows(Math.exp(-event.deltaY * 0.003), event.clientY - rect.top);
      } else if (event.altKey) {
        zoomColumns(Math.exp(-event.deltaY * 0.003));
      } else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        panBy(-(event.shiftKey ? event.deltaY : event.deltaX), 0);
      } else {
        panBy(0, -event.deltaY);
      }
    };

    let drag: { x: number; y: number } | null = null;
    let pressedAt: { x: number; y: number } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      drag = { x: event.clientX, y: event.clientY };
      pressedAt = { x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
      canvas.style.cursor = "grabbing";
    };
    const onPointerMove = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointerRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      if (drag) {
        panBy(event.clientX - drag.x, event.clientY - drag.y);
        drag = { x: event.clientX, y: event.clientY };
      } else {
        const { x, y } = pointerRef.current;
        const over = [...markerBoxesRef.current, ...edgeChipsRef.current].some((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
        canvas.style.cursor = over ? "pointer" : "crosshair";
        schedule();
      }
    };
    const endDrag = (event: PointerEvent) => {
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
          const plot = rect.width - PRICE_AXIS_WIDTH - PROFILE_WIDTH - LIVE_BOOK_WIDTH;
          const index = Math.round((Date.parse(chip.signal.time) - candles[0].time.getTime()) / (dataRef.current.intervalSeconds * 1000));
          viewport.offsetX = Math.max(-plot / 2, (candles.length - index) * viewport.columnWidth - viewport.columnWidth / 2 - plot / 2);
          viewport.centerIndex = Number(chip.signal.price) / dataRef.current.step;
          setFollow(false);
          dataRef.current.onSelectSignal?.(chip.signal);
          schedule();
        } else {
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
    const onDoubleClick = () => {
      viewportRef.current.offsetX = 0;
      setFollow(true);
      schedule();
    };

    const controls = { zoomRows, zoomColumns, follow: onDoubleClick };
    controlsRef.current = controls;

    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("pointerleave", onPointerLeave);
    canvas.addEventListener("dblclick", onDoubleClick);
    canvas.addEventListener("contextmenu", onContextMenu);
    const observer = new ResizeObserver(schedule);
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
      if (frame) window.cancelAnimationFrame(frame);
      scheduleRef.current = () => undefined;
      controlsRef.current = null;
    };
  }, []);


  return (
    <div className="chart-wrap">
      <div className="chart-controls" role="toolbar" aria-label="Chart zoom">
        <span>Rows</span>
        <button type="button" aria-label="Shrink price rows" onClick={() => controlsRef.current?.zoomRows(1 / 1.25)}>−</button>
        <button type="button" aria-label="Grow price rows" onClick={() => controlsRef.current?.zoomRows(1.25)}>+</button>
        <span>Candles</span>
        <button type="button" aria-label="Narrow candles" onClick={() => controlsRef.current?.zoomColumns(1 / 1.25)}>−</button>
        <button type="button" aria-label="Widen candles" onClick={() => controlsRef.current?.zoomColumns(1.25)}>+</button>
        <button type="button" className={following ? "active" : ""} onClick={() => controlsRef.current?.follow()}>
          {following ? "● Following price" : "Follow price"}
        </button>
      </div>
      <canvas ref={canvasRef} className="chart" aria-label={`${view} footprint chart`} />
      <p className="chart-help">
        Drag to pan · Wheel: price · Shift+wheel: time · ⌘/Ctrl+wheel: row zoom · Alt+wheel: candle width · Double-click: follow latest · Right-click: price alert
      </p>
    </div>
  );
}
