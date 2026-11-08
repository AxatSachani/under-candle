"use client";

import { useEffect, useRef } from "react";
import { canvasDpr } from "./lite";
import { Reveal, TiltCard } from "./motion";
import { liquidityAt, midRow } from "./sample-data";

type Style = "heat" | "thermal" | "bidask" | "walls" | "levels" | "walllines" | "bands";

const STYLES: { key: Style; name: string; use: string }[] = [
  { key: "heat", name: "Heat", use: "Size on one scale: the cleanest read of where liquidity concentrates." },
  { key: "thermal", name: "Thermal", use: "The classic order-book palette for watching liquidity build and withdraw." },
  { key: "bidask", name: "Bid / Ask", use: "Which side is stacking up. Watch liquidity flip as price passes through." },
  { key: "walls", name: "Walls", use: "Only significant walls in colour: do they hold, get absorbed or vanish?" },
  { key: "levels", name: "Levels", use: "Swing highs and lows run until swept: where resting stops sit." },
  { key: "walllines", name: "Wall lines", use: "Walls as lines: ● traded into, × pulled before price arrived." },
  { key: "bands", name: "Depth bands", use: "How far price can travel for a given amount of aggressive volume." },
];

const W = 320;
const H = 190;
const COLUMNS = 80;
const ROWS = 44;
const SPAN = 0.22;
const START = 0.31;

type Stop = [number, [number, number, number]];
const ramp = (stops: Stop[], value: number) => {
  const t = Math.max(0, Math.min(1, value));
  for (let index = 1; index < stops.length; index += 1) {
    const [end, to] = stops[index];
    if (t <= end) {
      const [start, from] = stops[index - 1];
      const f = (t - start) / (end - start || 1);
      return `rgb(${Math.round(from[0] + (to[0] - from[0]) * f)},${Math.round(from[1] + (to[1] - from[1]) * f)},${Math.round(from[2] + (to[2] - from[2]) * f)})`;
    }
  }
  const last = stops[stops.length - 1][1];
  return `rgb(${last.join(",")})`;
};
const BG: [number, number, number] = [8, 11, 18];
const INFERNO: Stop[] = [[0, BG], [0.2, [27, 12, 65]], [0.42, [120, 28, 109]], [0.62, [237, 105, 37]], [0.82, [251, 180, 26]], [1, [252, 255, 164]]];
const THERMAL: Stop[] = [[0, BG], [0.28, [10, 36, 72]], [0.48, [14, 90, 140]], [0.64, [30, 170, 200]], [0.78, [236, 222, 70]], [0.9, [250, 150, 30]], [1, [236, 52, 36]]];
const BLUE: Stop[] = [[0, BG], [0.4, [18, 52, 120]], [0.75, [36, 124, 240]], [1, [200, 236, 255]]];
const ORANGE: Stop[] = [[0, BG], [0.4, [110, 44, 12]], [0.75, [232, 112, 24]], [1, [255, 240, 200]]];
const GREY: Stop[] = [[0, BG], [1, [70, 80, 96]]];

function draw(context: CanvasRenderingContext2D, style: Style) {
  const cellW = W / COLUMNS;
  const cellH = H / ROWS;
  const rowOf = (y: number) => (0.5 - y / ROWS) * 48;
  const yOfRow = (row: number) => (0.5 - row / 48) * H;
  context.fillStyle = `rgb(${BG.join(",")})`;
  context.fillRect(0, 0, W, H);
  const lineStyle = style === "levels" || style === "walllines";
  if (!lineStyle) {
    for (let x = 0; x < COLUMNS; x += 1) {
      const t = START + (x / COLUMNS) * SPAN;
      const mid = midRow(t);
      let bidTotal = 0;
      let askTotal = 0;
      const cumulative = new Map<number, number>();
      if (style === "bands") {
        for (let y = ROWS - 1; y >= 0; y -= 1) if (rowOf(y) < mid) cumulative.set(y, (bidTotal += liquidityAt(t, rowOf(y))));
        for (let y = 0; y < ROWS; y += 1) if (rowOf(y) >= mid) cumulative.set(y, (askTotal += liquidityAt(t, rowOf(y))));
      }
      for (let y = 0; y < ROWS; y += 1) {
        // Curved like the terminal's scale: the book stays dark, walls stand out.
        const value = Math.pow(liquidityAt(t, rowOf(y)), 1.5);
        const ask = rowOf(y) >= mid;
        let color: string;
        if (style === "heat") color = ramp(INFERNO, value * 1.15);
        else if (style === "thermal") color = ramp(THERMAL, value * 1.1);
        else if (style === "bidask") color = ramp(ask ? ORANGE : BLUE, value * 1.2);
        else if (style === "walls") color = value > 0.5 ? (ask ? "rgb(255,182,70)" : "rgb(110,196,255)") : ramp(GREY, value * 1.6);
        else {
          const total = cumulative.get(y) ?? 0;
          const band = total < 2 ? 0 : total < 5 ? 1 : total < 9 ? 2 : 3;
          color = ramp(ask ? ORANGE : BLUE, [0.95, 0.7, 0.48, 0.25][band]);
        }
        context.fillStyle = color;
        context.fillRect(x * cellW, y * cellH, Math.ceil(cellW), Math.ceil(cellH));
      }
    }
    // Traded price path.
    context.strokeStyle = "rgba(255,255,255,0.95)";
    context.lineWidth = 1.5;
    context.beginPath();
    for (let x = 0; x <= COLUMNS; x += 1) {
      const y = yOfRow(midRow(START + (x / COLUMNS) * SPAN));
      if (x === 0) context.moveTo(0, y);
      else context.lineTo(x * cellW, y);
    }
    context.stroke();
    return;
  }

  // Candles from the price path, 16 bars.
  const bars = 16;
  const barW = W / bars;
  const candles = Array.from({ length: bars }, (_, index) => {
    const values = Array.from({ length: 6 }, (_, step) => midRow(START + ((index + step / 5) / bars) * SPAN));
    return { open: values[0], close: values[5], high: Math.max(...values) + 0.8, low: Math.min(...values) - 0.8 };
  });
  if (style === "levels") {
    candles.forEach((candle, index) => {
      if (index === 0 || index === bars - 1) return;
      const high = candle.high >= candles[index - 1].high && candle.high >= candles[index + 1].high;
      const low = candle.low <= candles[index - 1].low && candle.low <= candles[index + 1].low;
      for (const [isHigh, price] of [[high, candle.high], [low, candle.low]] as const) {
        if (!isHigh) continue;
        const swept = candles.slice(index + 1).findIndex((other) => (price === candle.high ? other.high > price : other.low < price));
        const end = swept === -1 ? W - 64 : (index + 1 + swept + 0.5) * barW;
        context.strokeStyle = price === candle.high ? (swept === -1 ? "rgba(236,214,84,1)" : "rgba(236,214,84,0.4)") : swept === -1 ? "rgba(84,182,236,1)" : "rgba(84,182,236,0.4)";
        context.lineWidth = swept === -1 ? 2 : 1;
        context.beginPath();
        context.moveTo((index + 0.5) * barW, yOfRow(price));
        context.lineTo(end, yOfRow(price));
        context.stroke();
        if (swept === -1) {
          context.fillStyle = price === candle.high ? "rgb(236,214,84)" : "rgb(84,182,236)";
          context.fillRect(W - 62, yOfRow(price) - 7, 58, 14);
          context.fillStyle = "#0a0e14";
          context.font = "bold 9px ui-monospace, monospace";
          context.fillText(price === candle.high ? "$62.9M" : "$137M", W - 58, yOfRow(price) + 3);
        }
      }
    });
  } else {
    // Wall lines: a few walls from the sample book, with their outcomes.
    const walls = [
      { row: 9, from: 0.1, to: 0.62, outcome: "pulled", ask: true },
      { row: -7, from: 0.25, to: 0.78, outcome: "traded", ask: false },
      { row: 15, from: 0.5, to: 1, outcome: "", ask: true },
      { row: -14, from: 0.05, to: 0.4, outcome: "traded", ask: false },
    ];
    for (const wall of walls) {
      const y = yOfRow(wall.row);
      context.strokeStyle = wall.ask ? "rgb(236,214,84)" : "rgb(84,182,236)";
      context.lineWidth = 2;
      context.beginPath();
      context.moveTo(wall.from * W, y);
      context.lineTo(wall.to * W - (wall.outcome ? 0 : 4), y);
      context.stroke();
      context.fillStyle = context.strokeStyle;
      if (wall.outcome === "traded") {
        context.beginPath();
        context.arc(wall.to * W, y, 3.5, 0, Math.PI * 2);
        context.fill();
      } else if (wall.outcome === "pulled") {
        context.beginPath();
        context.moveTo(wall.to * W - 4, y - 4);
        context.lineTo(wall.to * W + 4, y + 4);
        context.moveTo(wall.to * W + 4, y - 4);
        context.lineTo(wall.to * W - 4, y + 4);
        context.stroke();
      }
    }
  }
  candles.forEach((candle, index) => {
    const up = candle.close >= candle.open;
    const x = index * barW + barW / 2;
    context.strokeStyle = up ? "#22e39b" : "#ff5c70";
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(x, yOfRow(candle.high));
    context.lineTo(x, yOfRow(candle.low));
    context.stroke();
    context.fillStyle = up ? "#16c784" : "#ef4458";
    const top = yOfRow(Math.max(candle.open, candle.close));
    context.fillRect(x - barW * 0.28, top, barW * 0.56, Math.max(2, yOfRow(Math.min(candle.open, candle.close)) - top));
  });
}

function Preview({ style }: { style: Style }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    const dpr = canvasDpr();
    element.width = W * dpr;
    element.height = H * dpr;
    context.scale(dpr, dpr);
    draw(context, style);
  }, [style]);
  return <canvas ref={canvas} className="s-style-canvas" aria-hidden="true" />;
}

export function StylesGallery() {
  const track = useRef<HTMLDivElement>(null);
  const scrollBy = (direction: number) => track.current?.scrollBy({ left: direction * 340, behavior: "smooth" });
  return (
    <section className="s-section" id="styles" aria-labelledby="styles-title">
      <div className="s-container">
        <Reveal className="s-section-head row">
          <div>
            <p className="s-kicker">Liquidity map</p>
            <h2 id="styles-title" className="s-h2">One order book. <span className="s-grad">Seven ways to read it.</span></h2>
          </div>
          <div className="s-carousel-controls">
            <button type="button" className="s-icon-btn" onClick={() => scrollBy(-1)} aria-label="Previous styles">‹</button>
            <button type="button" className="s-icon-btn" onClick={() => scrollBy(1)} aria-label="Next styles">›</button>
          </div>
        </Reveal>
      </div>
      <div className="s-carousel" ref={track} tabIndex={0} aria-label="Liquidity map styles">
        {STYLES.map((style, index) => (
          <Reveal key={style.key} delay={index * 0.05} className="s-carousel-item">
            <TiltCard className="s-style-card s-glass" max={5}>
              <Preview style={style.key} />
              <div className="s-style-meta">
                <span className="s-style-index">0{index + 1}</span>
                <h3>{style.name}</h3>
                <p>{style.use}</p>
              </div>
            </TiltCard>
          </Reveal>
        ))}
      </div>
    </section>
  );
}
