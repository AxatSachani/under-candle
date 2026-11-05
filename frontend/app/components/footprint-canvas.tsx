"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { formatQuantity, indexBars, indexProfile } from "./footprint-data";
import type { FootprintBar, FootprintView, SessionProfile } from "./footprint-types";

// Layout, in CSS pixels. The canvas backing store is always viewport-sized
// (width × height × DPR ≤ 2), never proportional to the number of price levels.
const PRICE_AXIS_WIDTH = 78;
const PROFILE_WIDTH = 118;
const TIME_AXIS_HEIGHT = 22;
const SUMMARY_ROW_HEIGHT = 17;
const SUMMARY_LABELS = ["Volume", "Delta", "CVD", "Trades"] as const;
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

export function FootprintCanvas({
  bars,
  view,
  step,
  profile,
}: {
  bars: FootprintBar[];
  view: FootprintView;
  step: number;
  profile: SessionProfile | undefined;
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
  const scheduleRef = useRef<() => void>(() => undefined);
  const controlsRef = useRef<{ zoomRows: (factor: number) => void; zoomColumns: (factor: number) => void; follow: () => void } | null>(null);
  const [following, setFollowing] = useState(true);

  const indexed = useMemo(() => indexBars(bars, step), [bars, step]);
  const indexedProfile = useMemo(() => indexProfile(profile, step), [profile, step]);
  const lastPrice = useMemo(() => {
    for (let index = indexed.length - 1; index >= 0; index -= 1) {
      if (indexed[index].close !== null) return indexed[index].close;
    }
    return null;
  }, [indexed]);

  const dataRef = useRef({ indexed, indexedProfile, lastPrice, view, step });
  dataRef.current = { indexed, indexedProfile, lastPrice, view, step };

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
  }, [indexed, indexedProfile, lastPrice]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    let frame = 0;

    const layout = () => {
      const rect = canvas.getBoundingClientRect();
      const plotWidth = Math.max(1, rect.width - PRICE_AXIS_WIDTH - PROFILE_WIDTH);
      const plotHeight = Math.max(1, rect.height - TIME_AXIS_HEIGHT - SUMMARY_LABELS.length * SUMMARY_ROW_HEIGHT);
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

      const { indexed: candles, indexedProfile: sessionProfile, lastPrice: last, view: mode, step: priceStep } = dataRef.current;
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
            context.fillStyle = rgba(COLORS.bid, 0.08 + bidShare * 0.62);
            context.fillRect(cellsX, y + 0.5, half - 0.5, cellHeight);
            context.fillStyle = rgba(COLORS.ask, 0.08 + askShare * 0.62);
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
            const barY = y + Math.max(1, rowHeight * 0.12);
            const barHeight = Math.max(1, rowHeight - 1 - Math.max(1, rowHeight * 0.12) * 2);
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

      // ---- Session volume profile -----------------------------------------
      const profileX = plotWidth;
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
      const axisX = plotWidth + PROFILE_WIDTH;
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

      // ---- Time axis and per-candle summary --------------------------------
      const timeY = plotHeight;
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
      if (pointer && pointer.x < plotWidth && pointer.y < plotHeight) {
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
            `Candle Vol ${formatQuantity(candle.volume)}  Δ ${formatSigned(candle.delta)}`,
          ].filter(Boolean);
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
    const onPointerDown = (event: PointerEvent) => {
      drag = { x: event.clientX, y: event.clientY };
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
        schedule();
      }
    };
    const endDrag = (event: PointerEvent) => {
      drag = null;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      canvas.style.cursor = "crosshair";
    };
    const onPointerLeave = () => {
      pointerRef.current = null;
      schedule();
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
        Drag to pan · Wheel: price · Shift+wheel: time · ⌘/Ctrl+wheel: row zoom · Alt+wheel: candle width · Double-click: follow latest
      </p>
    </div>
  );
}
