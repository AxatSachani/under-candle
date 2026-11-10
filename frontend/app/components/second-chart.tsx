"use client";

import { memo, useMemo } from "react";
import type { Channel, CrosshairEvent, TradeBatch } from "./chart-link";
import type { Drawing } from "./drawings";
import { FootprintCanvas } from "./footprint-canvas";
import { rowSizeLabel } from "./footprint-data";
import { useRangeProfiles } from "./use-range-profiles";
import type { FootprintView, Market, SignalKind } from "./footprint-types";
import { useLiveFootprint, useTradesSocket } from "./use-live-footprint";

const Footprint = memo(FootprintCanvas);
const CANDLES = 100;
const PANES = ["delta" as const];

/** What the second chart shows; saved with the terminal settings and in layouts. */
export type SplitChart = { exchange: string; symbol: string; interval: string; aggregation: string };

/**
 * A second live footprint beside the main chart: its own market, interval and row size, the
 * main chart's layers, and a crosshair linked to it (time always, price on the same market).
 * Trades of the main chart's market come from the main socket; another market opens a
 * trades-only socket.
 */
export function SecondChart({
  chart,
  onChange,
  onClose,
  markets,
  intervals,
  intervalSeconds,
  mainMarket,
  mainTrades,
  crosshair,
  view,
  showSignals,
  showAbsorption,
  signalKinds,
  showVwap,
  signalTuning,
  drawings,
}: {
  chart: SplitChart;
  onChange: (next: SplitChart) => void;
  onClose: () => void;
  markets: Market[];
  intervals: readonly string[];
  intervalSeconds: Record<string, number>;
  /** "EXCHANGE:SYMBOL" of the main chart, whose trades arrive on `mainTrades`. */
  mainMarket: string;
  mainTrades: Channel<TradeBatch>;
  crosshair: Channel<CrosshairEvent>;
  view: FootprintView;
  showSignals: boolean;
  showAbsorption: boolean;
  signalKinds: SignalKind[];
  showVwap: boolean;
  /** The main chart's signal thresholds (the same rules on both charts). */
  signalTuning: string;
  /** The main chart's drawings when both show the same market (read-only here), else null. */
  drawings: Drawing[] | null;
}) {
  const market = markets.find((item) => item.exchange === chart.exchange && item.symbol === chart.symbol) ?? null;
  const marketKey = `${chart.exchange}:${chart.symbol}`;
  const sameMarket = marketKey === mainMarket;
  // Range profiles at this chart's row size (it can differ from the main chart's).
  const rangeProfiles = useRangeProfiles(sameMarket ? drawings : null, chart.exchange, chart.symbol, chart.aggregation);
  const ready = market !== null && market.display_aggregations.includes(chart.aggregation) && chart.interval in intervalSeconds;
  const ownTrades = useTradesSocket(chart.exchange, chart.symbol, ready && !sameMarket);
  const { data, signals, gaps, failed } = useLiveFootprint({
    exchange: chart.exchange,
    symbol: chart.symbol,
    interval: chart.interval,
    intervalSeconds: intervalSeconds[chart.interval] ?? 300,
    aggregation: chart.aggregation,
    candles: CANDLES,
    trades: sameMarket ? mainTrades : ownTrades,
    enabled: ready,
    tuning: signalTuning,
  });
  const bars = useMemo(() => data?.bars ?? [], [data]);
  const shownSignals = useMemo(
    () => signals.filter((signal) => signalKinds.includes(signal.kind) && (signal.kind === "absorption" ? showAbsorption : showSignals)),
    [signals, signalKinds, showSignals, showAbsorption],
  );
  const tradeGaps = useMemo(() => gaps.filter((gap) => gap.trades_complete !== true), [gaps]);
  const asset = chart.symbol.replace(/(USDT|USDC|BUSD|USD)$/, "") || chart.symbol;

  return (
    <section className="chart-panel second-chart" aria-label={`Second chart: ${chart.symbol} ${chart.interval}`}>
      <div className="legend second-chart-bar">
        {markets.length > 1 && (
          <select
            className="second-chart-select"
            aria-label="Second chart market"
            value={marketKey}
            onChange={(event) => {
              const [exchange, symbol] = event.target.value.split(":");
              const next = markets.find((item) => item.exchange === exchange && item.symbol === symbol);
              // Coins trade at very different prices, so a row size that reads well on one is too
              // fine or too coarse on another: another market starts at its own default.
              if (next) onChange({ ...chart, exchange, symbol, aggregation: next.display_aggregation_default });
            }}
          >
            {markets.map((item) => <option key={`${item.exchange}:${item.symbol}`} value={`${item.exchange}:${item.symbol}`}>{item.symbol}</option>)}
          </select>
        )}
        <div className="segmented" role="radiogroup" aria-label="Second chart interval">
          {intervals.map((value) => (
            <button key={value} type="button" role="radio" aria-checked={chart.interval === value} className={chart.interval === value ? "active" : ""} onClick={() => onChange({ ...chart, interval: value })}>
              {value}
            </button>
          ))}
        </div>
        <select
          className="second-chart-select"
          aria-label="Second chart row size"
          value={chart.aggregation}
          disabled={!market}
          onChange={(event) => onChange({ ...chart, aggregation: event.target.value })}
        >
          {(market?.display_aggregations ?? [chart.aggregation]).map((value) => <option key={value} value={value}>{rowSizeLabel(value)}</option>)}
        </select>
        <span className="second-chart-note" data-tip={sameMarket ? "The crosshair is linked to the main chart: time and price." : "Another market: the crosshair is linked by time only."}>
          {sameMarket ? "Linked: time + price" : "Linked: time"}
        </span>
        <button type="button" className="second-chart-close" aria-label="Close the second chart" data-tip="Close the second chart" onClick={onClose}>×</button>
      </div>
      {!ready ? (
        <div className="loading">This market or row size is not available.</div>
      ) : data === null ? (
        <div className="loading">{failed ? "Could not load this chart; retrying…" : "Loading…"}</div>
      ) : null}
      <Footprint
        asset={asset}
        bars={bars}
        view={view}
        step={Number(chart.aggregation)}
        profile={data?.session_profiles.at(-1)}
        intervalSeconds={intervalSeconds[chart.interval] ?? 300}
        signals={shownSignals}
        gaps={tradeGaps}
        panes={PANES}
        showBook={false}
        showProfile={false}
        showVwap={showVwap}
        drawings={sameMarket ? drawings : null}
        rangeProfiles={rangeProfiles}
        crosshair={crosshair}
        chartId="second"
        market={marketKey}
      />
    </section>
  );
}
