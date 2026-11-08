"use client";

import { useEffect, useRef } from "react";
import { canvasDpr, isLite } from "../lite";
import { useOnScreen } from "../motion";
import { BASE_PRICE, rng } from "../sample-data";

/**
 * A live market-depth chart, the picture every trader recognises: cumulative bids (green)
 * stepping out to the left of the mid price, asks (red) to the right, walls as tall steps with
 * their size. The book breathes slowly; hovering shows the price and the size you would have
 * to trade through to get there. Pauses off screen; reduced motion: still.
 */

const LEVELS = 70; // per side
const TICK = 2; // dollars per level
const WALLS = [
  { side: -1, level: 18, size: 412 },
  { side: -1, level: 47, size: 268 },
  { side: 1, level: 25, size: 356 },
  { side: 1, level: 58, size: 190 },
];

export function DepthChart({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [wrapRef, onScreen] = useOnScreen<HTMLDivElement>("60px");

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
    const random = rng(29);
    const base = Array.from({ length: 2 }, () => Array.from({ length: LEVELS }, (_, level) => 2 + random() * 9 + level * 0.12));
    const phase = Array.from({ length: 2 }, () => Array.from({ length: LEVELS }, () => random() * Math.PI * 2));
    let width = 0;
    let height = 0;
    let pointer: { x: number; y: number } | null = null;

    const resize = () => {
      width = wrap.clientWidth;
      height = wrap.clientHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    const onMove = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const onLeave = () => (pointer = null);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);

    const render = (time: number) => {
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      const t = time / 1000;
      const mid = BASE_PRICE + Math.round(Math.sin(t * 0.15) * 3) * 0.5;
      const centre = width / 2;
      const step = (width / 2 - 8) / LEVELS;
      const bottom = height - 24;
      // Cumulative size per side, walls included; the book breathes a little.
      const sides = [0, 1].map((side) => {
        let total = 0;
        return base[side].map((size, level) => {
          const wall = WALLS.find((item) => item.level === level && (item.side === 1) === (side === 1));
          total += size * (1 + 0.18 * Math.sin(t * 0.7 + phase[side][level])) + (wall ? wall.size : 0);
          return total;
        });
      });
      // Headroom above the deepest side keeps the top band clear for the wordmark.
      const max = Math.max(sides[0][LEVELS - 1], sides[1][LEVELS - 1]) * 1.45;
      const yOf = (value: number) => bottom - (value / max) * (bottom - 26);

      // Baseline and price axis.
      context.fillStyle = "rgba(255,255,255,0.07)";
      context.fillRect(0, bottom, width, 1);
      context.font = `500 10.5px ${mono}`;
      context.textBaseline = "alphabetic";
      context.fillStyle = "rgba(140,155,178,0.75)";
      for (let level = 20; level < LEVELS; level += 20) {
        for (const side of [-1, 1]) {
          const x = centre + side * level * step;
          context.fillRect(x, bottom, 1, 4);
          const label = (mid + side * level * TICK).toLocaleString("en-US");
          context.fillText(label, x - context.measureText(label).width / 2, bottom + 16);
        }
      }

      // Each side as a staircase with a gradient fill.
      [0, 1].forEach((side) => {
        const direction = side === 0 ? -1 : 1;
        const stroke = side === 0 ? "#22e39b" : "#ff5c70";
        const fill = context.createLinearGradient(0, 26, 0, bottom);
        fill.addColorStop(0, side === 0 ? "rgba(34,227,155,0.32)" : "rgba(255,92,112,0.32)");
        fill.addColorStop(1, side === 0 ? "rgba(34,227,155,0.02)" : "rgba(255,92,112,0.02)");
        context.beginPath();
        context.moveTo(centre + direction * 4, bottom);
        let x = centre + direction * 4;
        sides[side].forEach((value) => {
          const y = Math.round(yOf(value)) + 0.5;
          context.lineTo(x, y);
          x += direction * step;
          context.lineTo(x, y);
        });
        context.lineTo(x, bottom);
        context.closePath();
        context.fillStyle = fill;
        context.fill();
        context.beginPath();
        x = centre + direction * 4;
        context.moveTo(x, bottom);
        sides[side].forEach((value) => {
          const y = Math.round(yOf(value)) + 0.5;
          context.lineTo(x, y);
          x += direction * step;
          context.lineTo(x, y);
        });
        context.strokeStyle = stroke;
        context.lineWidth = 1.6;
        context.stroke();
      });

      // Wall labels on their steps.
      context.font = `700 10px ${mono}`;
      for (const wall of WALLS) {
        const side = wall.side === 1 ? 1 : 0;
        const x = centre + wall.side * (4 + (wall.level + 0.5) * step);
        const y = yOf(sides[side][wall.level]) - 10;
        const label = `${wall.size} BTC`;
        const w = context.measureText(label).width + 10;
        context.fillStyle = "rgba(8,12,20,0.85)";
        context.beginPath();
        context.roundRect(x - w / 2, y - 12, w, 16, 4);
        context.fill();
        context.fillStyle = "#f5c542";
        context.fillText(label, x - w / 2 + 5, y);
      }

      // The mid price.
      context.setLineDash([3, 4]);
      context.strokeStyle = "rgba(255,255,255,0.25)";
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(Math.round(centre) + 0.5, 20);
      context.lineTo(Math.round(centre) + 0.5, bottom);
      context.stroke();
      context.setLineDash([]);
      const midLabel = mid.toLocaleString("en-US", { minimumFractionDigits: 1 });
      context.font = `700 11px ${mono}`;
      const midW = context.measureText(midLabel).width + 14;
      context.fillStyle = "#eef6ff";
      context.beginPath();
      context.roundRect(centre - midW / 2, 4, midW, 18, 5);
      context.fill();
      context.fillStyle = "#04101c";
      context.fillText(midLabel, centre - midW / 2 + 7, 17);

      // Hover: price and size to trade through.
      if (pointer && pointer.y < bottom) {
        const side = pointer.x < centre ? 0 : 1;
        const level = Math.min(LEVELS - 1, Math.max(0, Math.floor((Math.abs(pointer.x - centre) - 4) / step)));
        const value = sides[side][level];
        const price = mid + (side === 0 ? -1 : 1) * (level + 1) * TICK;
        const x = Math.round(pointer.x) + 0.5;
        context.strokeStyle = "rgba(255,255,255,0.35)";
        context.beginPath();
        context.moveTo(x, 24);
        context.lineTo(x, bottom);
        context.stroke();
        context.fillStyle = side === 0 ? "#22e39b" : "#ff5c70";
        context.beginPath();
        context.arc(x, yOf(value), 3.5, 0, Math.PI * 2);
        context.fill();
        const text = `${side === 0 ? "Bids" : "Asks"} to ${price.toLocaleString("en-US", { minimumFractionDigits: 1 })} · ${Math.round(value).toLocaleString("en-US")} BTC`;
        context.font = `600 11px ${mono}`;
        const w = context.measureText(text).width + 16;
        const left = Math.min(width - w - 6, Math.max(6, x - w / 2));
        context.fillStyle = "rgba(8,12,20,0.92)";
        context.strokeStyle = "rgba(255,255,255,0.14)";
        context.beginPath();
        context.roundRect(left, yOf(value) - 34, w, 22, 6);
        context.fill();
        context.stroke();
        context.fillStyle = "#eef3fa";
        context.fillText(text, left + 8, yOf(value) - 19);
      }
    };

    if (reduce || !onScreen) {
      render(0);
      return () => {
        observer.disconnect();
        canvas.removeEventListener("pointermove", onMove);
        canvas.removeEventListener("pointerleave", onLeave);
      };
    }
    let raf = 0;
    const loop = (now: number) => {
      render(now);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
    };
  }, [onScreen, wrapRef]);

  return (
    <div ref={wrapRef} className={className} aria-hidden="true">
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%", display: "block" }} />
    </div>
  );
}
