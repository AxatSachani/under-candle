"use client";

import { memo, useEffect, useRef } from "react";
import { formatQuantity } from "./footprint-data";
import type { BookSnapshot } from "./footprint-types";
import { HELP, tip } from "./help-text";

const MAX_DPR = 2;

/** Cumulative resting quantity from the touch outward: bids to the left, asks to the right. */
export const DepthChart = memo(function DepthChart({ book, caption, asset = "BTC" }: { book: BookSnapshot | null; caption?: string; asset?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bookRef = useRef(book);
  bookRef.current = book;
  const assetRef = useRef(asset);
  assetRef.current = asset;
  const scheduleRef = useRef<() => void>(() => undefined);

  useEffect(() => scheduleRef.current(), [book]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return undefined;
    let frame = 0;

    const draw = () => {
      frame = 0;
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      if (canvas.width !== Math.floor(rect.width * dpr)) canvas.width = Math.floor(rect.width * dpr);
      if (canvas.height !== Math.floor(rect.height * dpr)) canvas.height = Math.floor(rect.height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      const { width, height } = rect;
      context.fillStyle = "#0a0e14";
      context.fillRect(0, 0, width, height);
      const current = bookRef.current;
      if (!current || !current.bids.length || !current.asks.length) {
        context.fillStyle = "#8b98aa";
        context.font = "11px Inter, system-ui, sans-serif";
        context.fillText("Waiting for order book…", 10, 20);
        return;
      }
      const cumulative = (levels: BookSnapshot["bids"]) => {
        let total = 0;
        return levels.map(([price, quantity]) => {
          total += Number(quantity);
          return [Number(price), total] as const;
        });
      };
      const bids = cumulative(current.bids);
      const asks = cumulative(current.asks);
      const low = bids[bids.length - 1][0];
      const high = asks[asks.length - 1][0];
      const maxDepth = Math.max(bids[bids.length - 1][1], asks[asks.length - 1][1]);
      const top = 22;
      const bottom = height - 16;
      const x = (price: number) => ((price - low) / (high - low || 1)) * width;
      const y = (depth: number) => bottom - (depth / maxDepth) * (bottom - top);

      const area = (points: readonly (readonly [number, number])[], fill: string, stroke: string) => {
        context.beginPath();
        context.moveTo(x(points[0][0]), bottom);
        let previousY = bottom;
        for (const [price, depth] of points) {
          context.lineTo(x(price), previousY);
          previousY = y(depth);
          context.lineTo(x(price), previousY);
        }
        context.lineTo(x(points[points.length - 1][0]), bottom);
        context.closePath();
        context.fillStyle = fill;
        context.fill();
        context.strokeStyle = stroke;
        context.stroke();
      };
      area(bids, "rgba(56, 132, 255, 0.28)", "#5c9dff");
      area(asks, "rgba(255, 150, 60, 0.28)", "#ffa257");

      const bestBid = bids[0];
      const bestAsk = asks[0];
      const totalBid = bids[bids.length - 1][1];
      const totalAsk = asks[asks.length - 1][1];
      context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textBaseline = "top";
      context.textAlign = "left";
      context.fillStyle = "#5c9dff";
      context.fillText(`Bids ${formatQuantity(totalBid)} ${assetRef.current}`, 6, 5);
      context.textAlign = "right";
      context.fillStyle = "#ffa257";
      context.fillText(`Asks ${formatQuantity(totalAsk)} ${assetRef.current}`, width - 6, 5);
      context.textBaseline = "bottom";
      context.textAlign = "center";
      context.fillStyle = "#cbd5e1";
      context.fillText(`mid ${((bestBid[0] + bestAsk[0]) / 2).toFixed(1)}`, width / 2, height - 2);
      context.fillStyle = "#6b7a90";
      context.textAlign = "left";
      context.fillText(low.toFixed(1), 4, height - 2);
      context.textAlign = "right";
      context.fillText(high.toFixed(1), width - 4, height - 2);
    };

    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(draw);
    };
    scheduleRef.current = schedule;
    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    schedule();
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
      scheduleRef.current = () => undefined;
    };
  }, []);

  return (
    <section className="side-panel depth" aria-label="Market depth">
      <header><h2 tabIndex={0} {...tip(HELP.marketDepth)}>Market depth</h2><span>{caption ?? (book ? `top ${Math.max(book.bids.length, book.asks.length)} levels per side` : "")}</span></header>
      <canvas ref={canvasRef} className="depth-canvas" aria-label="Cumulative order book depth chart" />
    </section>
  );
});
