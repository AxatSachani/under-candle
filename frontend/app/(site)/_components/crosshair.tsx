"use client";

import { useEffect, useRef } from "react";
import { BASE_PRICE } from "./sample-data";

/**
 * The page as a chart: a faint crosshair follows the mouse with a price tag on the right edge,
 * the way a trading terminal's cursor does. Scrolling moves the price too (the page is the
 * y-axis). Mouse only; hidden for touch, reduced motion and over charts with their own
 * readout. It never intercepts clicks.
 */
export function Crosshair() {
  const root = useRef<HTMLDivElement>(null);
  const tag = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const fine = window.matchMedia("(pointer: fine)").matches;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!fine || reduce) return;
    let x = -100;
    let y = -100;
    let raf = 0;
    const draw = () => {
      raf = 0;
      element.style.setProperty("--cx", `${x}px`);
      element.style.setProperty("--cy", `${y}px`);
      if (tag.current) {
        // $1 per 4 px of page height, centred on the base price at the top of the page.
        const price = BASE_PRICE + 400 - (window.scrollY + y) / 4;
        tag.current.textContent = price.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      x = event.clientX;
      y = event.clientY;
      // Charts with their own readout (the film's candle, the depth chart, the lens, the 404
      // dots) keep theirs: one price on screen at a time.
      const owned = event.target instanceof Element && event.target.closest(".s-film-stage, .s-footer-chart, .s-xray, .s-404-dots");
      if (owned) delete element.dataset.on;
      else element.dataset.on = "1";
      schedule();
    };
    const onLeave = () => delete element.dataset.on;
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("scroll", schedule, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("scroll", schedule);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div ref={root} className="s-crosshair" aria-hidden="true">
      <span className="s-ch-h" />
      <span className="s-ch-v" />
      <span ref={tag} className="s-ch-tag s-num" />
    </div>
  );
}
