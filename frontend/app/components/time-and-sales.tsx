"use client";

import { memo, useEffect, useMemo, useState } from "react";
import { apiJson } from "../lib/api";
import type { FeedHealth } from "./feed-health";
import { filteredPrints, formatQuantity, groupTape, type GroupedPrint } from "./footprint-data";
import type { LargeOrder, TapeTrade } from "./footprint-types";
import { HELP, tip } from "./help-text";
import { useHealth } from "./live-health";

// In the market's own coin; the larger sizes are for coins priced far below BTC.
const LARGE_TRADE_OPTIONS = ["0.1", "0.5", "1", "5", "10", "50", "100", "500"] as const;
type LargeTrade = (typeof LARGE_TRADE_OPTIONS)[number];
const MIN_SIZE_OPTIONS = ["all", ...LARGE_TRADE_OPTIONS] as const;
type MinSize = (typeof MIN_SIZE_OPTIONS)[number];
// Prints this many times the large threshold get the strongest highlight.
const HUGE_MULTIPLE = 5;
const ROW_LIMIT = 300;
// With a size filter, stored orders fill the list back this far (newest first, ROW_LIMIT of them).
const FILTER_HISTORY_HOURS = 6;
const FILTER_REFRESH_MS = 30_000;

const timeFormat = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const priceFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 });
/**
 * Executed trades, newest first. With "Group fills" on, fills sharing a timestamp and side
 * are shown as one aggressive order (summed size, VWAP). Large prints are highlighted; a size
 * filter hides smaller orders and back-fills the list from stored trades.
 */
export const TimeAndSales = memo(function TimeAndSales({
  trades,
  live,
  health,
  exchange,
  symbol,
  asset = "BTC",
  defaultLarge = "1",
}: {
  trades: TapeTrade[];
  live: boolean;
  health: FeedHealth;
  exchange: string;
  symbol: string;
  asset?: string;
  defaultLarge?: LargeTrade;
}) {
  const [large, setLarge] = useState<LargeTrade>(defaultLarge);
  const [minSize, setMinSize] = useState<MinSize>("all");
  const [grouped, setGrouped] = useState(true);
  // Live with a size filter: orders that passed it, kept after they leave the short tape buffer.
  const [kept, setKept] = useState<GroupedPrint[]>([]);
  const threshold = Number(large);
  const min = minSize === "all" ? 0 : Number(minSize);

  // Live only: in a replay the tape already holds the stored trades up to the replay clock.
  useEffect(() => {
    setKept([]);
    if (!min || !live) return undefined;
    let active = true;
    const load = () => {
      const parameters = new URLSearchParams({ exchange, symbol, interval: "1h", candles: String(FILTER_HISTORY_HOURS), min_quantity: minSize, limit: String(ROW_LIMIT) });
      apiJson<{ orders?: LargeOrder[] }>(`/api/v1/trades/large?${parameters.toString()}`, { cache: "no-store" })
        .then((body) => {
          if (!active || !Array.isArray(body.orders)) return;
          const orders = body.orders.map((order) => ({ event_time: order.event_time, price: order.vwap, quantity: order.quantity, aggressor_side: order.aggressor_side, fills: order.fills }));
          setKept((current) => filteredPrints(current, orders, min));
        })
        .catch(() => {
          // The streamed orders still show; the next refresh tries again.
        });
    };
    load();
    const timer = window.setInterval(load, FILTER_REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [exchange, symbol, minSize, min, live]);

  // A size filter counts whole orders, so it always groups fills.
  const base: GroupedPrint[] = useMemo(
    () => (grouped || min ? groupTape(trades) : trades.map((trade) => ({ ...trade, fills: 1 }))),
    [grouped, trades, min],
  );
  useEffect(() => {
    if (min && live) setKept((current) => filteredPrints(base, current, min));
  }, [base, min, live]);
  // In a replay the tape is the stored trades up to the replay clock: filter it as it is.
  const rows = !min ? base : live ? kept : base.filter((print) => Number(print.quantity) >= min);

  return (
    <section className="side-panel tape" aria-label="Time and sales">
      <header>
        <h2 tabIndex={0} {...tip(HELP.tape)}>Time &amp; sales</h2>
        <label data-tip={min ? "A size filter counts whole orders, so fills are always grouped while it is on." : "Show fills with the same timestamp and side as one aggressive order."}>
          <input type="checkbox" checked={grouped || min > 0} disabled={min > 0} onChange={(event) => setGrouped(event.target.checked)} />
          Group fills
        </label>
        <label data-tip={`Highlight prints at least this size; ${HUGE_MULTIPLE}× it gets the strongest highlight.`}>
          Large ≥
          <select aria-label="Large trade threshold" value={large} onChange={(event) => setLarge(event.target.value as LargeTrade)}>
            {LARGE_TRADE_OPTIONS.map((value) => <option key={value} value={value}>{value} {asset}</option>)}
          </select>
        </label>
      </header>
      <TapeMeter health={health} live={live} asset={asset} minSize={minSize} onMinSize={setMinSize} />
      <div className="tape-head" aria-hidden="true"><span>Time</span><span>Price</span><span>Size</span><span>Side</span></div>
      <div className="tape-body" role="table">
        {rows.map((trade, index) => {
          const quantity = Number(trade.quantity);
          const time = new Date(trade.event_time);
          const side = trade.aggressor_side === "BUY" ? "buy" : "sell";
          const size = quantity >= threshold * HUGE_MULTIPLE ? " large huge" : quantity >= threshold ? " large" : "";
          return (
            <div key={`${trade.event_time}-${index}`} role="row" className={`tape-row ${side}${size}`}>
              <span>{timeFormat.format(time)}.{String(time.getMilliseconds()).padStart(3, "0")}</span>
              <span>{priceFormat.format(Number(trade.price))}</span>
              <span>{formatQuantity(quantity)}{trade.fills > 1 && <small className="fills"> ×{trade.fills}</small>}</span>
              <span>{trade.aggressor_side}</span>
            </div>
          );
        })}
        {!rows.length && (
          <p className="empty">
            {min ? `No orders of ${minSize} ${asset} or more ${live ? `in the last ${FILTER_HISTORY_HOURS} h` : "in the loaded trades"}.` : live ? "Waiting for trades…" : "Loading trades…"}
          </p>
        )}
      </div>
    </section>
  );
});

/** Trades per second and the buy/sell split of traded size over the health window; re-renders on its own. */
function TapeMeter({ health, live, asset, minSize, onMinSize }: { health: FeedHealth; live: boolean; asset: string; minSize: MinSize; onMinSize: (value: MinSize) => void }) {
  const snapshot = useHealth(health);
  const rate = live ? snapshot.tradesPerSecond : null;
  const buy = live ? snapshot.buyShare : null;
  return (
    <div className="tape-meter">
      <span className="tape-rate" data-tip="Binance aggregate trades per second over the last 10 s (one aggregate trade = one taker order at one price).">
        <b>{rate === null ? "—" : rate.toFixed(rate < 10 ? 1 : 0)}</b> trades/s
      </span>
      <span className="tape-flow" data-tip="Share of the traded size bought (green) and sold (red) by aggressors over the last 10 s." role="img" aria-label={buy === null ? "Buy and sell split unavailable" : `${Math.round(buy * 100)}% bought`}>
        <i style={{ width: `${buy === null ? 50 : buy * 100}%` }} className={buy === null ? "empty" : ""} />
        <em>{buy === null ? "—" : `${Math.round(buy * 100)}% buy`}</em>
      </span>
      <label data-tip="Hide orders smaller than this. The list is filled back with stored orders from the last 6 hours.">
        Hide &lt;
        <select aria-label="Minimum order size" value={minSize} onChange={(event) => onMinSize(event.target.value as MinSize)}>
          {MIN_SIZE_OPTIONS.map((value) => <option key={value} value={value}>{value === "all" ? "none" : `${value} ${asset}`}</option>)}
        </select>
      </label>
    </div>
  );
}
