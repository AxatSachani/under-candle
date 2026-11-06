"use client";

import { useMemo, useRef, useState } from "react";

export type EquityPoint = { time: string; value: number; label: string };

const WIDTH = 760;
const HEIGHT = 220;
const PAD = { left: 64, right: 16, top: 12, bottom: 26 };
const timeFormat = new Intl.DateTimeFormat([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

/** Cumulative result after each closed trade (one series, one axis), with a hover readout. */
export function EquityChart({ points, unit }: { points: EquityPoint[]; unit: string }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const geometry = useMemo(() => {
    const values = [0, ...points.map((point) => point.value)];
    let low = Math.min(...values);
    let high = Math.max(...values);
    if (high === low) {
      high += 1;
      low -= 1;
    }
    const pad = (high - low) * 0.08;
    low -= pad;
    high += pad;
    const plotWidth = WIDTH - PAD.left - PAD.right;
    const plotHeight = HEIGHT - PAD.top - PAD.bottom;
    // x = trade number (start at 0 = before the first trade), so bursts of trades stay readable.
    const x = (index: number) => PAD.left + (points.length ? (index / points.length) * plotWidth : 0);
    const y = (value: number) => PAD.top + ((high - value) / (high - low)) * plotHeight;
    const step = niceStep((high - low) / 4);
    const ticks: number[] = [];
    for (let tick = Math.ceil(low / step) * step; tick <= high; tick += step) ticks.push(Number(tick.toFixed(10)));
    const path = [`M${x(0)},${y(0)}`, ...points.map((point, index) => `L${x(index + 1)},${y(point.value)}`)].join(" ");
    return { x, y, ticks, path };
  }, [points]);

  if (!points.length) return <p className="muted">No trades in this run.</p>;
  const format = (value: number) => `${value > 0 ? "+" : ""}${value.toLocaleString("en-US", { maximumFractionDigits: unit === "R" ? 2 : 0 })}${unit === "R" ? "R" : ""}`;
  const active = hover !== null ? points[hover] : null;

  return (
    <div className="equity-chart">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={`Cumulative result over ${points.length} trades, ending at ${format(points[points.length - 1].value)}`}
        onPointerMove={(event) => {
          const rect = svgRef.current?.getBoundingClientRect();
          if (!rect) return;
          const relative = ((event.clientX - rect.left) / rect.width) * WIDTH;
          const index = Math.round(((relative - PAD.left) / (WIDTH - PAD.left - PAD.right)) * points.length) - 1;
          setHover(Math.max(0, Math.min(points.length - 1, index)));
        }}
        onPointerLeave={() => setHover(null)}
      >
        {geometry.ticks.map((tick) => (
          <g key={tick}>
            <line x1={PAD.left} x2={WIDTH - PAD.right} y1={geometry.y(tick)} y2={geometry.y(tick)} className={tick === 0 ? "zero" : "grid"} />
            <text x={PAD.left - 8} y={geometry.y(tick)} className="axis" textAnchor="end" dominantBaseline="middle">{format(tick)}</text>
          </g>
        ))}
        <text x={PAD.left} y={HEIGHT - 6} className="axis">trade 1</text>
        <text x={WIDTH - PAD.right} y={HEIGHT - 6} className="axis" textAnchor="end">trade {points.length}</text>
        <path d={geometry.path} className="line" />
        {active && hover !== null && (
          <>
            <line x1={geometry.x(hover + 1)} x2={geometry.x(hover + 1)} y1={PAD.top} y2={HEIGHT - PAD.bottom} className="crosshair" />
            <circle cx={geometry.x(hover + 1)} cy={geometry.y(active.value)} r={4} className="dot" />
          </>
        )}
      </svg>
      <div className="equity-readout" aria-live="polite">
        {active && hover !== null
          ? <>Trade {hover + 1} · {timeFormat.format(new Date(active.time))} · {active.label} · cumulative <b>{format(active.value)}</b></>
          : <>Hover for each trade · final <b>{format(points[points.length - 1].value)}</b></>}
      </div>
    </div>
  );
}

function niceStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const scaled = raw / power;
  return (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10) * power;
}
