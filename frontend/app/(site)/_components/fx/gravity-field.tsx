"use client";

import { useEffect, useRef, type RefObject } from "react";
import { canvasDpr, isLite } from "../lite";
import { useOnScreen } from "../motion";

type Dot = { x: number; y: number; vx: number; vy: number; size: number; color: string };

const COLORS = ["rgba(34,227,155,", "rgba(255,92,112,", "rgba(58,214,255,", "rgba(245,197,66,"];

/**
 * Trades as particles orbiting a target (the call-to-action button). They are pulled toward it
 * and swirl around it while the pointer pushes them away. Hovering the target turns up the
 * pull so the flow pours into it. Pauses off screen; nothing renders under reduced motion.
 */
export function GravityField({ target, className }: { target: RefObject<HTMLElement | null>; className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [wrapRef, onScreen] = useOnScreen<HTMLDivElement>("60px");

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || !onScreen) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || isLite()) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const dpr = canvasDpr();
    let width = 0;
    let height = 0;
    const resize = () => {
      width = wrap.clientWidth;
      height = wrap.clientHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);

    const spawn = (anywhere: boolean): Dot => {
      const edge = Math.random() * 4;
      const x = anywhere ? Math.random() * width : edge < 2 ? (edge < 1 ? 0 : width) : Math.random() * width;
      const y = anywhere ? Math.random() * height : edge >= 2 ? (edge < 3 ? 0 : height) : Math.random() * height;
      const big = Math.random() > 0.93;
      return { x, y, vx: (Math.random() - 0.5) * 40, vy: (Math.random() - 0.5) * 40, size: big ? 2.6 + Math.random() * 2.4 : 0.8 + Math.random() * 1.4, color: COLORS[Math.floor(Math.random() * COLORS.length)] };
    };
    const dots = Array.from({ length: Math.round(Math.min(260, (width * height) / 2600)) }, () => spawn(true));
    // The canvas ignores the pointer (content sits above it); listen on the card that holds it.
    const host = wrap.parentElement ?? wrap;
    let pointer: { x: number; y: number } | null = null;
    let hot = false;
    const onMove = (event: PointerEvent) => {
      const rect = wrap.getBoundingClientRect();
      pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const onLeave = () => (pointer = null);
    const onEnter = () => (hot = true);
    const onExit = () => (hot = false);
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerleave", onLeave);
    target.current?.addEventListener("pointerenter", onEnter);
    target.current?.addEventListener("pointerleave", onExit);

    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const box = wrap.getBoundingClientRect();
      const aim = target.current?.getBoundingClientRect();
      const cx = aim ? aim.left + aim.width / 2 - box.left : width / 2;
      const cy = aim ? aim.top + aim.height / 2 - box.top : height / 2;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      const pull = hot ? 2600 : 900;
      for (let index = 0; index < dots.length; index += 1) {
        const dot = dots[index];
        const dx = cx - dot.x;
        const dy = cy - dot.y;
        const distance = Math.max(30, Math.hypot(dx, dy));
        // Gravity toward the button plus a swirl around it.
        dot.vx += ((dx / distance) * pull + (-dy / distance) * 320) * dt * (60 / distance + 0.25);
        dot.vy += ((dy / distance) * pull + (dx / distance) * 320) * dt * (60 / distance + 0.25);
        if (pointer) {
          const px = dot.x - pointer.x;
          const py = dot.y - pointer.y;
          const near = Math.hypot(px, py);
          if (near < 110 && near > 0.1) {
            dot.vx += (px / near) * (110 - near) * 26 * dt;
            dot.vy += (py / near) * (110 - near) * 26 * dt;
          }
        }
        dot.vx *= 0.985;
        dot.vy *= 0.985;
        dot.x += dot.vx * dt;
        dot.y += dot.vy * dt;
        // Swallowed by the button or flung out of frame: a new trade arrives from the edge.
        if (distance < 34 || dot.x < -40 || dot.x > width + 40 || dot.y < -40 || dot.y > height + 40) dots[index] = spawn(false);
        const alpha = Math.min(1, 0.25 + 90 / distance);
        context.fillStyle = `${dot.color}${alpha.toFixed(2)})`;
        context.beginPath();
        context.arc(dot.x, dot.y, dot.size, 0, Math.PI * 2);
        context.fill();
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", onLeave);
      target.current?.removeEventListener("pointerenter", onEnter);
      target.current?.removeEventListener("pointerleave", onExit);
    };
  }, [onScreen, target, wrapRef]);

  return (
    <div ref={wrapRef} className={className} aria-hidden="true">
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%", display: "block" }} />
    </div>
  );
}
