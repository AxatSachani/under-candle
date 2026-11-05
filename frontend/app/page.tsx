"use client";

import { useEffect, useMemo, useState } from "react";
import { FootprintCanvas } from "./components/footprint-canvas";
import { formatQuantity, historicalRange, isFootprintResponse, isMarketStatus, mergeBars, rowSizeLabel } from "./components/footprint-data";
import type { FootprintResponse, FootprintView } from "./components/footprint-types";

type Trade = { price: string; quantity: string; aggressor_side: "BUY" | "SELL"; event_time?: string };

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h"] as const;
const INTERVAL_SECONDS: Record<(typeof INTERVALS)[number], number> = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600 };
const HISTORY = ["50", "100", "200"] as const;
// The full history (and session profile) is re-read periodically; in between only
// the newest two candles are fetched and merged, keeping polling cheap.
const FULL_REFRESH_MS = 15_000;
const LIVE_REFRESH_MS = 2_000;
const LIVE_CANDLES = 2;

const numberOrZero = (value: string | null | undefined): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const priceText = (value: string | null | undefined): string => {
  if (value === null || value === undefined) return "—";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(Number(value));
};

const signed = (value: number) => (value > 0 ? `+${formatQuantity(value)}` : formatQuantity(value));

export default function Home() {
  const [data, setData] = useState<FootprintResponse | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<"connecting" | "live" | "offline">("connecting");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [interval, setIntervalValue] = useState<(typeof INTERVALS)[number]>("5m");
  // Row sizes come from the API (whole multiples of the instrument tick), so the UI cannot
  // offer a size the backend rejects. "1" is the backend's default and always supported.
  const [aggregation, setAggregation] = useState("1");
  const [rowSizes, setRowSizes] = useState<string[]>([]);
  const [priceTick, setPriceTick] = useState<string | null>(null);
  const [history, setHistory] = useState<(typeof HISTORY)[number]>("100");
  const [view, setView] = useState<FootprintView>("cluster");
  const [trade, setTrade] = useState<Trade | null>(null);
  // Empty string = live. Otherwise a local "YYYY-MM-DDTHH:mm" end time for a historical replay of stored trades.
  const [rangeEnd, setRangeEnd] = useState("");
  const [draftEnd, setDraftEnd] = useState("");

  useEffect(() => {
    let active = true;
    let fullInFlight = false;
    let liveInFlight = false;
    const limit = Number(history);
    setData(null);

    const range = rangeEnd ? historicalRange(rangeEnd, INTERVAL_SECONDS[interval], limit) : null;

    const fetchFootprint = async (candles: number, sessions = true): Promise<FootprintResponse> => {
      const parameters = new URLSearchParams({
        symbol: "BTCUSDT",
        interval,
        candles: String(candles),
        aggregation,
        session_timezone: "UTC",
        session_start_hour: "0",
        sessions: String(sessions),
      });
      if (range) {
        parameters.set("start", range.start);
        parameters.set("end", range.end);
      }
      const response = await fetch(`${API}/api/v1/footprint?${parameters.toString()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Footprint API returned HTTP ${response.status}`);
      const result: unknown = await response.json();
      if (!isFootprintResponse(result)) throw new Error("Footprint API returned an unexpected response");
      return result;
    };

    const handleError = (error: unknown) => {
      if (active) setApiError(error instanceof Error ? error.message : "Footprint API unavailable");
    };

    const loadFull = async () => {
      if (fullInFlight) return;
      fullInFlight = true;
      try {
        const result = await fetchFootprint(limit);
        if (!active) return;
        setData(result);
        setApiError(null);
        setUpdatedAt(new Date());
      } catch (error) {
        handleError(error);
      } finally {
        fullInFlight = false;
      }
    };

    const loadLive = async () => {
      if (liveInFlight || fullInFlight) return;
      liveInFlight = true;
      try {
        const result = await fetchFootprint(LIVE_CANDLES, false);
        if (!active) return;
        setData((current) => (current ? { ...current, bars: mergeBars(current.bars, result.bars, limit) } : current));
        setApiError(null);
        setUpdatedAt(new Date());
      } catch (error) {
        handleError(error);
      } finally {
        liveInFlight = false;
      }
    };

    void loadFull();
    // A historical range is immutable stored data: load once, no polling.
    const fullTimer = range ? 0 : window.setInterval(() => void loadFull(), FULL_REFRESH_MS);
    const liveTimer = range ? 0 : window.setInterval(() => void loadLive(), LIVE_REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(fullTimer);
      window.clearInterval(liveTimer);
    };
  }, [aggregation, history, interval, rangeEnd]);

  useEffect(() => {
    let active = true;
    const loadStatus = async () => {
      try {
        const response = await fetch(`${API}/api/v1/market/status`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Market status returned HTTP ${response.status}`);
        const status: unknown = await response.json();
        if (!isMarketStatus(status)) throw new Error("Market status returned an unexpected response");
        if (!active) return;
        setRowSizes(status.display_aggregations);
        setPriceTick(status.price_tick);
        setAggregation((current) => (status.display_aggregations.includes(current) ? current : status.display_aggregation_default));
      } catch (error) {
        if (active) setApiError(error instanceof Error ? error.message : "Market status unavailable");
      }
    };
    void loadStatus();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let socket: WebSocket | null = null;
    let retry = 0;
    let stopped = false;
    const connect = () => {
      socket = new WebSocket(`${API.replace(/^http/, "ws")}/ws/market?symbol=BTCUSDT`);
      socket.onopen = () => setStreamStatus("live");
      socket.onmessage = (event) => {
        try {
          const incoming = JSON.parse(event.data) as Trade;
          if (incoming.price) setTrade(incoming);
        } catch {
          // Non-trade control messages are ignored.
        }
      };
      socket.onclose = () => {
        if (stopped) return;
        setStreamStatus("offline");
        retry = window.setTimeout(connect, 3_000);
      };
    };
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      socket?.close();
    };
  }, []);

  const bars = useMemo(() => data?.bars ?? [], [data]);
  const stats = useMemo(() => {
    const traded = bars.filter((bar) => bar.rows.length);
    const latest = traded.at(-1);
    let rangeDelta = 0;
    let rangeVolume = 0;
    for (const bar of bars) {
      rangeDelta += numberOrZero(bar.delta);
      rangeVolume += numberOrZero(bar.volume);
    }
    const highs = traded.map((bar) => numberOrZero(bar.high));
    const lows = traded.map((bar) => numberOrZero(bar.low));
    const first = traded[0];
    const change = latest && first ? numberOrZero(latest.close) - numberOrZero(first.open) : 0;
    return {
      latest,
      rangeDelta,
      rangeVolume,
      high: highs.length ? Math.max(...highs) : null,
      low: lows.length ? Math.min(...lows) : null,
      change,
      changePercent: first ? (change / numberOrZero(first.open)) * 100 : 0,
    };
  }, [bars]);
  const profile = data?.session_profiles.at(-1);
  const step = Number(aggregation);
  const latestDelta = numberOrZero(stats.latest?.delta);

  return (
    <main className="terminal">
      <header className="topbar">
        <div className="instrument">
          <div>
            <small>COINSWITCH FUTURES · EXCHANGE_2</small>
            <h1>BTCUSDT <span>PERP</span></h1>
          </div>
          <div className={`last ${stats.change >= 0 ? "up" : "down"}`}>
            <b>{priceText(stats.latest?.close)}</b>
            <span>{stats.latest ? `${stats.change >= 0 ? "+" : ""}${stats.change.toFixed(1)} (${stats.changePercent.toFixed(2)}%) over loaded range` : "—"}</span>
          </div>
        </div>
        <div className="controls">
          <div className="segmented" role="radiogroup" aria-label="Candle interval">
            {INTERVALS.map((value) => (
              <button key={value} type="button" role="radio" aria-checked={interval === value} className={interval === value ? "active" : ""} onClick={() => setIntervalValue(value)}>
                {value}
              </button>
            ))}
          </div>
          <label>Row size
            <select
              aria-label="Display aggregation"
              title={priceTick ? `Whole multiples of the ${rowSizeLabel(priceTick)} price tick` : undefined}
              value={aggregation}
              disabled={!rowSizes.length}
              onChange={(event) => setAggregation(event.target.value)}
            >
              {(rowSizes.length ? rowSizes : [aggregation]).map((value) => <option key={value} value={value}>{rowSizeLabel(value)}</option>)}
            </select>
          </label>
          <label>History
            <select aria-label="Candles loaded" value={history} onChange={(event) => setHistory(event.target.value as typeof history)}>
              {HISTORY.map((value) => <option key={value} value={value}>{value} bars</option>)}
            </select>
          </label>
          <form
            className="replay"
            onSubmit={(event) => {
              event.preventDefault();
              setRangeEnd(draftEnd);
            }}
          >
            <label>End
              <input type="datetime-local" aria-label="Historical range end" value={draftEnd} max={new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16)} onChange={(event) => setDraftEnd(event.target.value)} />
            </label>
            <button type="submit" disabled={!draftEnd}>Load</button>
            <button type="button" className={rangeEnd ? "" : "active"} onClick={() => { setRangeEnd(""); setDraftEnd(""); }}>
              {rangeEnd ? "Back to live" : "● Live"}
            </button>
          </form>
          <div className="segmented tabs" role="tablist" aria-label="Footprint visualization">
            <button role="tab" type="button" aria-selected={view === "cluster"} className={view === "cluster" ? "active" : ""} onClick={() => setView("cluster")}>Cluster</button>
            <button role="tab" type="button" aria-selected={view === "hybrid"} className={view === "hybrid" ? "active" : ""} onClick={() => setView("hybrid")}>Hybrid</button>
          </div>
        </div>
      </header>

      <section className="stats">
        <div><label>{rangeEnd ? "Historical range high / low" : "Range high / low"}</label><b>{stats.high !== null ? `${priceText(String(stats.high))} / ${priceText(String(stats.low))}` : "—"}</b></div>
        <div><label>Current candle</label><b>Vol {formatQuantity(numberOrZero(stats.latest?.volume))} · <span className={latestDelta >= 0 ? "green" : "red"}>Δ {signed(latestDelta)}</span> · {stats.latest?.trades ?? 0} trades</b></div>
        <div><label>Loaded range ({bars.length} bars)</label><b>Vol {formatQuantity(stats.rangeVolume)} · <span className={stats.rangeDelta >= 0 ? "green" : "red"}>Δ {signed(stats.rangeDelta)}</span></b></div>
        <div><label title="All trades in the UTC session (from 00:00) of the latest loaded bar">Session {profile ? (profile.complete ? "(UTC, complete)" : rangeEnd ? "(UTC, to range end)" : "(UTC, in progress)") : "(UTC)"} POC · VAH · VAL</label><b className="gold">{priceText(profile?.poc)} · {priceText(profile?.vah)} · {priceText(profile?.val)}</b></div>
        <div><label>Last print</label><b className={trade?.aggressor_side === "BUY" ? "green" : trade ? "red" : ""}>{trade ? `${trade.aggressor_side} ${priceText(trade.price)} × ${trade.quantity}` : "—"}</b></div>
        <div className="status">
          <span className={apiError ? "bad" : data ? "good" : ""}>API {apiError ? "error" : data ? "ok" : "loading"}</span>
          <span className={streamStatus === "live" ? "good" : streamStatus === "offline" ? "bad" : ""}>Stream {streamStatus}</span>
          <span>{updatedAt ? `Updated ${updatedAt.toLocaleTimeString([], { hour12: false })}` : ""}</span>
        </div>
      </section>

      {rangeEnd && data && (
        <p className="replay-banner">
          Historical view · {bars.length} bars ending {new Date(rangeEnd).toLocaleString([], { hour12: false })} (local) · not updating
        </p>
      )}
      {apiError && <p className="error-banner" role="alert">{apiError}. Showing the last data received.</p>}

      <section className="chart-panel">
        <div className="legend">
          {view === "cluster" ? (
            <>
              <span><i className="swatch bid" />Bid = aggressive sell</span>
              <span><i className="swatch ask" />Ask = aggressive buy</span>
              <span><b className="red">Bold</b>/<b className="green">bold</b> = diagonal imbalance ≥ 3:1</span>
            </>
          ) : (
            <>
              <span><i className="swatch bid" />Sell volume</span>
              <span><i className="swatch ask" />Buy volume</span>
              <span>Number = level delta · ■ diagonal imbalance · shaded = candle value area (70%)</span>
            </>
          )}
          <span><i className="swatch stack" />Stacked imbalance (3+)</span>
          <span><i className="swatch poc" />POC</span>
          <span className="units">Quantities in BTC · {rowSizeLabel(aggregation)} price rows{priceTick ? ` (tick ${rowSizeLabel(priceTick)})` : ""} · times local</span>
        </div>
        {data === null && !apiError ? <div className="loading">Loading footprint…</div> : null}
        <FootprintCanvas bars={bars} view={view} step={step} profile={profile} />
      </section>
      <footer>Analytics only · No order execution · Built from executed CoinSwitch trades; the feed has no trade IDs, so gaps during reconnects are possible.</footer>
    </main>
  );
}
