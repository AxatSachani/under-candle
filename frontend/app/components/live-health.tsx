"use client";

import { useEffect, useState } from "react";
import { HEALTH_WINDOW_MS, type FeedHealth, type HealthSnapshot } from "./feed-health";
import { HELP } from "./help-text";
import { Popover } from "./popover";

// Past these the feed is shown as delayed: BTC and ETH trade many times a second.
const SLOW_LATENCY_MS = 1_500;
const QUIET_TRADE_MS = 15_000;

const duration = (ms: number) =>
  ms < 1_000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1_000).toFixed(1)} s` : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;

/** Re-reads the feed health once a second; only this component re-renders. */
export function useHealth(health: FeedHealth): HealthSnapshot {
  const [snapshot, setSnapshot] = useState(() => health.snapshot());
  useEffect(() => {
    setSnapshot(health.snapshot());
    const timer = window.setInterval(() => setSnapshot(health.snapshot()), 1_000);
    return () => window.clearInterval(timer);
  }, [health]);
  return snapshot;
}

/**
 * The header's live indicator: stream state and exchange → screen latency, with the details
 * (clock check, last trade, rate, reconnects, gaps in view) one click away.
 */
export function LiveHealth({ health, status, tradeGaps, bookGaps }: { health: FeedHealth; status: "connecting" | "live" | "offline"; tradeGaps: number; bookGaps: number }) {
  const snapshot = useHealth(health);
  const delayed = status === "live" && ((snapshot.latency ?? 0) > SLOW_LATENCY_MS || (snapshot.lastTradeAge ?? 0) > QUIET_TRADE_MS);
  const tone = status === "offline" ? "offline" : status === "connecting" ? "connecting" : delayed ? "delayed" : "live";
  const label = status === "live" ? "Live" : status === "offline" ? "Reconnecting…" : "Connecting…";
  const seconds = HEALTH_WINDOW_MS / 1_000;
  return (
    <Popover
      label={<>● {label}{status === "live" && snapshot.latency !== null && <small>{duration(snapshot.latency)}</small>}</>}
      help={HELP.live}
      align="right"
      caret={false}
      buttonClassName={`live-dot health-button ${tone}`}
    >
      <div className="menu-section health-panel">
        <h3>Feed health</h3>
        <dl>
          <dt>Exchange → screen</dt>
          <dd className={(snapshot.latency ?? 0) > SLOW_LATENCY_MS ? "warn" : ""}>{snapshot.latency === null ? "measuring…" : `${duration(snapshot.latency)} median`}</dd>
          <dt>Clock</dt>
          <dd>{snapshot.clockError === null ? "checking…" : `checked against the server ±${Math.max(1, Math.round(snapshot.clockError))} ms`}</dd>
          <dt>Last trade</dt>
          <dd className={(snapshot.lastTradeAge ?? 0) > QUIET_TRADE_MS ? "warn" : ""}>{snapshot.lastTradeAge === null ? "—" : `${duration(snapshot.lastTradeAge)} ago`}</dd>
          <dt>Trades</dt>
          <dd>{snapshot.tradesPerSecond === null ? "—" : `${snapshot.tradesPerSecond.toFixed(snapshot.tradesPerSecond < 10 ? 1 : 0)} /s`}{snapshot.buyShare !== null && ` · ${Math.round(snapshot.buyShare * 100)}% bought`}</dd>
          <dt>Connection</dt>
          <dd className={status !== "live" ? "warn" : ""}>{status === "live" && snapshot.connectedFor !== null ? `up ${duration(snapshot.connectedFor)}` : label} · {snapshot.reconnects} reconnect{snapshot.reconnects === 1 ? "" : "s"}</dd>
          <dt>Gaps in view</dt>
          <dd className={tradeGaps ? "warn" : ""}>{tradeGaps ? `${tradeGaps} with missing trades, marked on the chart` : "no missing trades"}{bookGaps ? ` · ${bookGaps} order-book only` : ""}</dd>
        </dl>
        <small className="muted">
          Latency is the median over the last {seconds} s, from each trade&apos;s time at Binance to its arrival here, timed on the
          server&apos;s clock so this computer&apos;s clock does not skew it. It includes up to 0.1 s of batching.
        </small>
      </div>
    </Popover>
  );
}
