"use client";

import { memo, useEffect, useMemo, useRef } from "react";
import { bookRows, continuousLadder, formatQuantity, wallThreshold, type IndexedProfile } from "./footprint-data";
import type { BookSnapshot } from "./footprint-types";
import { HELP, tip } from "./help-text";

const ROWS_PER_SIDE = 20;

/**
 * Bid/ask footprint ladder: resting liquidity from the latest order book snapshot next to
 * the volume traded at each price row in the current session.
 */
export const DepthLadder = memo(function DepthLadder({
  book,
  touch = book,
  step,
  session,
  lastPrice,
  source,
}: {
  /** The book to draw (grouped rows at `step`, or exact levels). */
  book: BookSnapshot | null;
  /** The exact top of book, for the spread and time. */
  touch?: BookSnapshot | null;
  step: number;
  session: IndexedProfile | null;
  lastPrice: number | null;
  /** Where the rows come from (e.g. full depth), shown in the footer. */
  source?: string;
}) {
  const rows = useMemo(() => (book ? continuousLadder(book, step, ROWS_PER_SIDE) : []), [book, step]);
  // Centre the touch when the row size changes or the first book arrives; after that the
  // viewer's own scrolling is left alone.
  const bodyRef = useRef<HTMLDivElement>(null);
  const centred = useRef<number | null>(null);
  useEffect(() => {
    if (!rows.length || centred.current === step) return;
    centred.current = step;
    const body = bodyRef.current;
    const touch = body?.querySelector<HTMLElement>(".ladder-row.touch");
    if (body && touch) body.scrollTop = touch.offsetTop - body.offsetTop - body.clientHeight / 2 + touch.clientHeight / 2;
  }, [rows, step]);
  // Rows far above the typical resting size in this book are marked as walls.
  const wall = useMemo(
    () => (book ? wallThreshold([...bookRows(book, step).values()].map((row) => Math.max(row.bid, row.ask))) : Infinity),
    [book, step],
  );
  const decimals = step < 1 ? 2 : 0;
  const priceFormat = useMemo(
    () => new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }),
    [decimals],
  );
  const restingMax = Math.max(0, ...rows.map((row) => Math.max(row.bid, row.ask)));
  const tradedMax = Math.max(
    0,
    ...rows.map((row) => {
      const traded = session?.rows.get(row.index);
      return traded ? Math.max(traded.bid, traded.ask) : 0;
    }),
  );
  const lastIndex = lastPrice === null ? null : Math.floor(Math.round(lastPrice * 1e8) / Math.round(step * 1e8));
  const bestBid = touch?.bids[0]?.[0];
  const bestAsk = touch?.asks[0]?.[0];
  const touchIndex = bestBid ? Math.floor(Math.round(Number(bestBid) * 1e8) / Math.round(step * 1e8)) : null;
  const spread = bestBid && bestAsk ? Number(bestAsk) - Number(bestBid) : null;

  return (
    <section className="side-panel ladder" aria-label="Bid ask footprint ladder">
      <header>
        <h2 tabIndex={0} {...tip(HELP.ladder)}>Depth ladder</h2>
        <span>{touch ? `spread ${spread?.toFixed(2)} · ${new Date(touch.event_time).toLocaleTimeString([], { hour12: false })}` : "waiting for book…"}</span>
      </header>
      <div className="ladder-head" aria-hidden="true">
        <span>Sold</span><span>Bid</span><span>Price</span><span>Ask</span><span>Bought</span>
      </div>
      <div className="ladder-body" role="table" ref={bodyRef}>
        {rows.map((row) => {
          const traded = session?.rows.get(row.index);
          const isLast = row.index === lastIndex;
          return (
            <div key={row.index} role="row" className={`ladder-row${isLast ? " last" : ""}${row.index === touchIndex ? " touch" : ""}${row.ask > 0 && row.bid === 0 ? " ask-side" : row.bid > 0 && row.ask === 0 ? " bid-side" : ""}`}>
              <span className="traded sell" style={bar(traded?.bid ?? 0, tradedMax, "right", "239, 68, 88")}>{traded?.bid ? formatQuantity(traded.bid) : ""}</span>
              <span className={`resting bid${row.bid >= wall ? " wall" : ""}`} data-tip={row.bid >= wall ? "Liquidity wall: at least 3× the average resting row." : undefined} style={bar(row.bid, restingMax, "right", "56, 132, 255")}>{row.bid ? formatQuantity(row.bid) : ""}</span>
              <span className="price">{priceFormat.format(row.price)}</span>
              <span className={`resting ask${row.ask >= wall ? " wall" : ""}`} data-tip={row.ask >= wall ? "Liquidity wall: at least 3× the average resting row." : undefined} style={bar(row.ask, restingMax, "left", "255, 150, 60")}>{row.ask ? formatQuantity(row.ask) : ""}</span>
              <span className="traded buy" style={bar(traded?.ask ?? 0, tradedMax, "left", "22, 199, 132")}>{traded?.ask ? formatQuantity(traded.ask) : ""}</span>
            </div>
          );
        })}
        {!rows.length && <p className="empty">No order book snapshot yet.</p>}
      </div>
      <footer>Resting: {source ?? (book ? `top ${Math.max(book.bids.length, book.asks.length)} levels per side` : "latest book")}; outlined = wall (≥ 3× average row). Sold/Bought: traded this UTC session.</footer>
    </section>
  );
});

function bar(value: number, max: number, from: "left" | "right", rgb: string): React.CSSProperties {
  if (!value || !max) return {};
  const share = Math.max(4, Math.round((value / max) * 100));
  return {
    background: `linear-gradient(to ${from === "left" ? "right" : "left"}, rgba(${rgb}, 0.38) ${share}%, transparent ${share}%)`,
  };
}
