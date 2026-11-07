"use client";

import { memo, useMemo, useState } from "react";
import { formatQuantity, groupTape, type GroupedPrint } from "./footprint-data";
import type { TapeTrade } from "./footprint-types";
import { HELP, tip } from "./help-text";

const LARGE_TRADE_OPTIONS = ["0.1", "0.5", "1", "5"] as const;

const timeFormat = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const priceFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 });

/**
 * Executed trades, newest first. With "Group fills" on, fills sharing a timestamp and side
 * are shown as one aggressive order (summed size, VWAP). Large prints are highlighted.
 */
export const TimeAndSales = memo(function TimeAndSales({ trades, live }: { trades: TapeTrade[]; live: boolean }) {
  const [large, setLarge] = useState<(typeof LARGE_TRADE_OPTIONS)[number]>("1");
  const [grouped, setGrouped] = useState(true);
  const threshold = Number(large);
  const rows: GroupedPrint[] = useMemo(
    () => (grouped ? groupTape(trades) : trades.map((trade) => ({ ...trade, fills: 1 }))),
    [grouped, trades],
  );
  return (
    <section className="side-panel tape" aria-label="Time and sales">
      <header>
        <h2 tabIndex={0} {...tip(HELP.tape)}>Time &amp; sales</h2>
        <label data-tip="Show fills with the same timestamp and side as one aggressive order.">
          <input type="checkbox" checked={grouped} onChange={(event) => setGrouped(event.target.checked)} />
          Group fills
        </label>
        <label>
          Large ≥
          <select aria-label="Large trade threshold" value={large} onChange={(event) => setLarge(event.target.value as typeof large)}>
            {LARGE_TRADE_OPTIONS.map((value) => <option key={value} value={value}>{value} BTC</option>)}
          </select>
        </label>
      </header>
      <div className="tape-head" aria-hidden="true"><span>Time</span><span>Price</span><span>Size</span><span>Side</span></div>
      <div className="tape-body" role="table">
        {rows.map((trade, index) => {
          const quantity = Number(trade.quantity);
          const time = new Date(trade.event_time);
          const side = trade.aggressor_side === "BUY" ? "buy" : "sell";
          return (
            <div key={`${trade.event_time}-${index}`} role="row" className={`tape-row ${side}${quantity >= threshold ? " large" : ""}`}>
              <span>{timeFormat.format(time)}.{String(time.getMilliseconds()).padStart(3, "0")}</span>
              <span>{priceFormat.format(Number(trade.price))}</span>
              <span>{formatQuantity(quantity)}{trade.fills > 1 && <small className="fills"> ×{trade.fills}</small>}</span>
              <span>{trade.aggressor_side}</span>
            </div>
          );
        })}
        {!trades.length && <p className="empty">{live ? "Waiting for trades…" : "Loading trades…"}</p>}
      </div>
    </section>
  );
});
