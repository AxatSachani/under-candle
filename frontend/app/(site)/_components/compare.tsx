"use client";

import { animate, motion, useAnimationFrame, useMotionTemplate, useMotionValue, useReducedMotion } from "motion/react";
import { useMemo, useRef, useState } from "react";
import { Reveal } from "./motion";
import { heatColor, liquidityAt, midRow } from "./sample-data";

const W = 900;
const H = 380;
const BARS = 30;
const START = 0.52;
const SPAN = 0.18;
const CELLS_X = 90;
const CELLS_Y = 48;
const LENS = 120; // lens radius in px
const FULL = 1400;

/** Two decimals: server and browser must print identical SVG attributes. */
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * An X-ray lens over a candle chart: wherever it passes, the same bars show their order flow
 * (resting liquidity, big trades and the absorption that held the low). It follows the pointer
 * or a finger and wanders on its own when idle. One button reveals the whole chart.
 */
export function Compare() {
  const reduce = useReducedMotion();
  const frame = useRef<HTMLDivElement>(null);
  const lx = useMotionValue(38);
  const ly = useMotionValue(55);
  const radius = useMotionValue(LENS);
  const lastPointer = useRef(0);
  const [full, setFull] = useState(false);
  const clip = useMotionTemplate`circle(${radius}px at ${lx}% ${ly}%)`;
  const ringLeft = useMotionTemplate`${lx}%`;
  const ringTop = useMotionTemplate`${ly}%`;

  const candles = useMemo(
    () =>
      Array.from({ length: BARS }, (_, index) => {
        const values = Array.from({ length: 6 }, (_, step) => midRow(START + ((index + step / 5) / BARS) * SPAN));
        return { open: values[0], close: values[5], high: Math.max(...values) + 0.9, low: Math.min(...values) - 0.9 };
      }),
    [],
  );
  // The price scale fits the candles with a margin of rows above and below.
  const [top, rows] = useMemo(() => {
    const high = Math.max(...candles.map((candle) => candle.high));
    const low = Math.min(...candles.map((candle) => candle.low));
    const pad = (high - low) * 0.45 + 2;
    return [high + pad, high - low + pad * 2];
  }, [candles]);
  const heat = useMemo(() => {
    const cells: { x: number; y: number; value: number }[] = [];
    for (let x = 0; x < CELLS_X; x += 1) {
      for (let y = 0; y < CELLS_Y; y += 1) {
        cells.push({ x, y, value: Math.pow(liquidityAt(START + (x / CELLS_X) * SPAN, top - ((y + 0.5) / CELLS_Y) * rows), 1.3) });
      }
    }
    return cells;
  }, [top, rows]);
  const yOf = (row: number) => round(((top - row) / rows) * H);
  const barW = W / BARS;

  useAnimationFrame((time) => {
    if (reduce || full || performance.now() - lastPointer.current < 1800) return;
    // Idle: the lens drifts across the chart on a slow figure-of-eight.
    const t = time / 1000;
    lx.set(50 + 34 * Math.sin(t * 0.42));
    ly.set(52 + 22 * Math.sin(t * 0.84 + 0.6));
  });

  const follow = (clientX: number, clientY: number) => {
    const rect = frame.current?.getBoundingClientRect();
    if (!rect || full) return;
    lastPointer.current = performance.now();
    lx.set(Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100)));
    ly.set(Math.max(0, Math.min(100, ((clientY - rect.top) / rect.height) * 100)));
  };

  const toggleFull = () => {
    const next = !full;
    setFull(next);
    animate(radius, next ? FULL : LENS, { duration: reduce ? 0 : 0.9, ease: [0.22, 1, 0.36, 1] });
  };

  const chart = (flow: boolean) => (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true" shapeRendering="crispEdges">
      {flow && heat.map((cell, index) => (
        <rect key={index} x={round((cell.x * W) / CELLS_X)} y={round((cell.y * H) / CELLS_Y)} width={W / CELLS_X + 1} height={H / CELLS_Y + 1} fill={heatColor(cell.value)} />
      ))}
      {[0.2, 0.4, 0.6, 0.8].map((line) => <line key={line} x1="0" x2={W} y1={line * H} y2={line * H} stroke="rgba(255,255,255,0.05)" />)}
      {candles.map((candle, index) => {
        const up = candle.close >= candle.open;
        const x = index * barW + barW / 2;
        const top = yOf(Math.max(candle.open, candle.close));
        return (
          <g key={index} shapeRendering="geometricPrecision">
            <line x1={x} x2={x} y1={yOf(candle.high)} y2={yOf(candle.low)} stroke={up ? "#22e39b" : "#ff5c70"} strokeWidth="1.5" />
            <rect x={x - barW * 0.3} y={top} width={barW * 0.6} height={Math.max(2, yOf(Math.min(candle.open, candle.close)) - top)} rx="2" fill={up ? "#16c784" : "#ef4458"} opacity={flow ? 0.92 : 1} />
            {flow && index % 4 === 1 && <circle cx={x} cy={yOf((candle.open + candle.close) / 2)} r={6 + (index % 3) * 4} fill={up ? "rgba(34,227,155,0.3)" : "rgba(255,92,112,0.3)"} stroke={up ? "#22e39b" : "#ff5c70"} strokeWidth="1.2" />}
          </g>
        );
      })}
      {flow && (
        <>
          <circle shapeRendering="geometricPrecision" cx={barW * 11.5} cy={yOf(candles[11].low) + 4} r="16" fill="none" stroke="#22e39b" strokeWidth="2" />
          <text x={barW * 11.5 + 22} y={yOf(candles[11].low) + 8} fill="#22e39b" fontSize="13" fontWeight="600" fontFamily="var(--font-mono)">A · 256 BTC absorbed</text>
        </>
      )}
    </svg>
  );

  return (
    <section className="s-section" aria-labelledby="compare-title">
      <div className="s-container">
        <Reveal className="s-section-head row">
          <div>
            <p className="s-kicker">Why order flow</p>
            <h2 id="compare-title" className="s-h2">Candles show what happened. <span className="s-grad">Order flow shows why.</span></h2>
            <p className="s-lead">Move the lens over the chart. The same bars, X-rayed: resting liquidity, big trades and the absorption that held the low.</p>
          </div>
          <button type="button" className="s-btn s-btn-glass" aria-pressed={full} onClick={toggleFull}>
            {full ? "Back to the lens" : "X-ray the whole chart"}
          </button>
        </Reveal>
        <Reveal>
          <div
            ref={frame}
            className={`s-compare s-xray s-glass${full ? " full" : ""}`}
            onPointerMove={(event) => follow(event.clientX, event.clientY)}
            onPointerDown={(event) => follow(event.clientX, event.clientY)}
          >
            <div className="s-compare-layer">{chart(false)}</div>
            <motion.div className="s-compare-layer flow" style={{ clipPath: clip, WebkitClipPath: clip }}>{chart(true)}</motion.div>
            <motion.span className="s-lens" style={{ left: ringLeft, top: ringTop, opacity: full ? 0 : 1 }} aria-hidden="true">
              <span className="s-lens-label">X-RAY</span>
            </motion.span>
            <span className="s-compare-tag left">Candles</span>
            <span className="s-compare-tag right">Order flow inside the lens</span>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
