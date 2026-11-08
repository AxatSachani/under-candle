"use client";

import { useEffect, useRef } from "react";
import { canvasDpr, isLite } from "../lite";
import { heatColor } from "../sample-data";

type Dot = { hx: number; hy: number; x: number; y: number; vx: number; vy: number; color: string };

/**
 * Text drawn as order-book cells: each dot springs back to its place in the letters, the
 * pointer sweeps them aside like price through a wall and a click scatters them all.
 * Reduced motion: the dots sit still.
 */
export function ParticleText({ text, className }: { text: string; className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches || isLite();
    const root = document.querySelector(".s-root");
    const family = (root && getComputedStyle(root).getPropertyValue("--font-display").trim()) || "sans-serif";
    const dpr = canvasDpr();
    let width = 0;
    let height = 0;
    let dots: Dot[] = [];
    let cell = 6;

    const build = () => {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      cell = width < 500 ? 5 : 7;
      // Rasterise the text offscreen and keep one dot per filled cell.
      const scratch = document.createElement("canvas");
      scratch.width = width;
      scratch.height = height;
      const draw = scratch.getContext("2d")!;
      draw.fillStyle = "#fff";
      draw.textAlign = "center";
      draw.textBaseline = "middle";
      draw.font = `800 100px ${family}`;
      const size = Math.min((width * 0.92 * 100) / (draw.measureText(text).width || 1), height * 0.95);
      draw.font = `800 ${size}px ${family}`;
      draw.fillText(text, width / 2, height / 2);
      const pixels = draw.getImageData(0, 0, width, height).data;
      const previous = dots;
      dots = [];
      for (let y = 0; y < height; y += cell) {
        for (let x = 0; x < width; x += cell) {
          if (pixels[(y * width + x) * 4 + 3] < 128) continue;
          const old = previous[dots.length];
          dots.push({ hx: x, hy: y, x: old?.x ?? Math.random() * width, y: old?.y ?? Math.random() * height, vx: 0, vy: 0, color: heatColor(0.45 + 0.55 * (1 - y / height) * Math.random() + 0.1) });
        }
      }
      if (reduce) dots.forEach((dot) => ((dot.x = dot.hx), (dot.y = dot.hy)));
    };

    let pointer: { x: number; y: number } | null = null;
    const onMove = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const onLeave = () => (pointer = null);
    const onClick = () => {
      for (const dot of dots) {
        dot.vx += (Math.random() - 0.5) * 1600;
        dot.vy += (Math.random() - 0.5) * 1600;
      }
    };

    const render = () => {
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      const size = cell * 0.72;
      for (const dot of dots) {
        context.fillStyle = dot.color;
        context.fillRect(dot.x - size / 2, dot.y - size / 2, size, size);
      }
    };

    build();
    const observer = new ResizeObserver(build);
    observer.observe(canvas);
    document.fonts?.ready.then(build);
    if (reduce) {
      render();
      return () => observer.disconnect();
    }
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("click", onClick);
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.033, (now - last) / 1000);
      last = now;
      for (const dot of dots) {
        dot.vx += (dot.hx - dot.x) * 14 * dt;
        dot.vy += (dot.hy - dot.y) * 14 * dt;
        if (pointer) {
          const dx = dot.x - pointer.x;
          const dy = dot.y - pointer.y;
          const distance = Math.hypot(dx, dy);
          if (distance < 70 && distance > 0.1) {
            dot.vx += (dx / distance) * (70 - distance) * 60 * dt;
            dot.vy += (dy / distance) * (70 - distance) * 60 * dt;
          }
        }
        dot.vx *= 0.88;
        dot.vy *= 0.88;
        dot.x += dot.vx * dt;
        dot.y += dot.vy * dt;
      }
      render();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("click", onClick);
    };
  }, [text]);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
}
