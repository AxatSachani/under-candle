"use client";

import { useEffect, useRef } from "react";
import { canvasDpr, isLite } from "../lite";
import { useOnScreen } from "../motion";
import { BASE_PRICE, ROW, heatColor, liquidityAt, midRow } from "../sample-data";

/**
 * A crisp, readable liquidity map (the terminal's own chart, drawn cell by cell at screen
 * resolution). Resting size shows as heat cells only where there is real size, so walls stand
 * out as bars. The traded price ends at "now" with its tag on the price axis, over labelled
 * walls and a grid. Time scrolls slowly to the left. Pauses off screen; reduced motion: still.
 */

const CELL_W = 9;
const CELL_H = 7;
const LOOP = 420; // columns per loop of the sample data (midRow and the walls wrap without a seam)
const ROW_SPAN = 46; // price rows shown top to bottom
const NOW = 0.84; // "now" sits at this share of the width
const SPEED = 1.6; // columns per second

const priceOf = (row: number) => BASE_PRICE + Math.round(row) * ROW;
const fmt = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function LiquidityChart({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [wrapRef, onScreen] = useOnScreen<HTMLDivElement>("60px");
  const offset = useRef(160);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches || isLite();
    const root = document.querySelector(".s-root");
    const mono = (root && getComputedStyle(root).getPropertyValue("--font-mono").trim()) || "monospace";
    const dpr = canvasDpr();
    let width = 0;
    let height = 0;
    let rows = 0;
    let strip: HTMLCanvasElement | null = null;
    const rowAt = (r: number) => ROW_SPAN * (0.5 - (r + 0.5) / rows); // row offset from the centre
    const yOfRow = (row: number) => (0.5 - row / ROW_SPAN) * rows * CELL_H;

    const build = () => {
      width = wrap.clientWidth;
      height = wrap.clientHeight;
      rows = Math.ceil(height / CELL_H);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      // One loop of the book, pre-drawn crisp: a 1px gap between cells, nothing where the book is thin.
      strip = document.createElement("canvas");
      strip.width = LOOP * CELL_W * dpr;
      strip.height = rows * CELL_H * dpr;
      const draw = strip.getContext("2d")!;
      draw.scale(dpr, dpr);
      for (let c = 0; c < LOOP; c += 1) {
        const t = c / LOOP;
        for (let r = 0; r < rows; r += 1) {
          const value = liquidityAt(t, rowAt(r));
          if (value < 0.4) continue;
          const level = (value - 0.4) / 0.6;
          draw.globalAlpha = 0.18 + 0.82 * level;
          draw.fillStyle = heatColor(0.42 + 0.58 * level);
          draw.fillRect(c * CELL_W, r * CELL_H, CELL_W - 1, CELL_H - 1);
        }
      }
    };

    const render = () => {
      if (!strip) return;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      const nowX = Math.round(width * NOW);
      const axisX = width - 64;

      // Grid: a line every 8 rows, with prices on the axis.
      context.font = `500 11px ${mono}`;
      context.textBaseline = "middle";
      for (let row = -24; row <= 24; row += 8) {
        const y = Math.round(yOfRow(row)) + 0.5;
        context.fillStyle = "rgba(255,255,255,0.05)";
        context.fillRect(0, y, axisX, 1);
        context.fillStyle = "rgba(160,176,198,0.75)";
        context.fillText(priceOf(row).toLocaleString("en-US"), axisX + 10, y);
      }

      // The book up to "now", scrolled; cell-aligned to device pixels so it stays sharp.
      const first = offset.current - nowX / CELL_W; // column at x = 0
      const shift = Math.round(((((first % LOOP) + LOOP) % LOOP) * CELL_W) * dpr) / dpr;
      context.save();
      context.beginPath();
      context.rect(0, 0, nowX, height);
      context.clip();
      for (let x = -shift; x < nowX; x += LOOP * CELL_W) context.drawImage(strip, x, 0, LOOP * CELL_W, rows * CELL_H);
      context.restore();

      // The resting book at "now", continuing to the axis faintly (what is waiting for price).
      const nowT = ((offset.current % LOOP) + LOOP) % LOOP / LOOP;
      let biggest = { value: 0, row: 0 };
      for (let r = 0; r < rows; r += 1) {
        const row = rowAt(r);
        const value = liquidityAt(nowT, row);
        if (value > biggest.value && Math.abs(row - midRow(nowT)) > 2) biggest = { value, row };
        if (value < 0.4) continue;
        const level = (value - 0.4) / 0.6;
        context.globalAlpha = 0.1 + 0.4 * level;
        context.fillStyle = heatColor(0.42 + 0.58 * level);
        context.fillRect(nowX + 2, r * CELL_H, (axisX - nowX - 6) * (0.25 + 0.75 * level), CELL_H - 1);
      }
      context.globalAlpha = 1;

      // The traded price.
      context.beginPath();
      for (let x = 0; x <= nowX; x += 3) {
        const t = ((((first + x / CELL_W) % LOOP) + LOOP) % LOOP) / LOOP;
        const y = yOfRow(midRow(t));
        if (x === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      }
      const priceY = yOfRow(midRow(nowT));
      context.lineTo(nowX, priceY);
      context.strokeStyle = "rgba(236,246,255,0.92)";
      context.lineWidth = 1.6;
      context.shadowColor = "rgba(58,214,255,0.8)";
      context.shadowBlur = 8;
      context.stroke();
      context.shadowBlur = 0;

      // "Now": a dashed line to the axis, the head and the price tag.
      context.setLineDash([3, 4]);
      context.strokeStyle = "rgba(58,214,255,0.55)";
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(nowX, Math.round(priceY) + 0.5);
      context.lineTo(axisX, Math.round(priceY) + 0.5);
      context.stroke();
      context.setLineDash([]);
      context.fillStyle = "#fff";
      context.beginPath();
      context.arc(nowX, priceY, 3.5, 0, Math.PI * 2);
      context.fill();
      const tag = fmt(BASE_PRICE + midRow(nowT) * ROW);
      context.font = `700 11px ${mono}`;
      context.fillStyle = "#3ad6ff";
      context.fillRect(axisX + 2, priceY - 9, 62, 18);
      context.fillStyle = "#021018";
      context.fillText(tag, axisX + 6, priceY);

      // Label the biggest wall near "now".
      if (biggest.value > 0.72) {
        const y = yOfRow(biggest.row);
        const label = `WALL ${Math.round(biggest.value * 520)} BTC`;
        context.font = `700 10px ${mono}`;
        const labelW = context.measureText(label).width + 12;
        context.fillStyle = "rgba(8,12,20,0.88)";
        context.strokeStyle = "rgba(245,197,66,0.8)";
        context.lineWidth = 1;
        context.beginPath();
        context.roundRect(nowX - labelW - 10, y - 9, labelW, 18, 4);
        context.fill();
        context.stroke();
        context.fillStyle = "#ffe2a0";
        context.fillText(label, nowX - labelW - 4, y);
      }

      // Time axis: "now" marker.
      context.fillStyle = "rgba(58,214,255,0.8)";
      context.font = `600 10px ${mono}`;
      context.fillText("NOW", nowX - 11, height - 10);
    };

    build();
    render();
    const observer = new ResizeObserver(() => {
      build();
      render();
    });
    observer.observe(wrap);
    if (reduce || !onScreen) return () => observer.disconnect();
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      offset.current += ((now - last) / 1000) * SPEED;
      last = now;
      render();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [onScreen, wrapRef]);

  return (
    <div ref={wrapRef} className={className} aria-hidden="true">
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%", display: "block" }} />
    </div>
  );
}
