"use client";

import { useEffect, useState } from "react";
import { apiJson, failureMessage, wsUrl } from "../lib/api";
import { Channel, type TradeBatch } from "./chart-link";
import { changeTouchesWindow, isDataChanged, isFootprintResponse, isSignalList, isTapeTrade, mergeBars, mergeSignals } from "./footprint-data";
import type { FeedGap, FootprintResponse, OrderFlowSignal } from "./footprint-types";
import { addTrade, decimalUnits, isLiveSnapshot, isoSeconds, liveBarFromSnapshot, liveBarToFootprint, liveTrade, nextLiveBar, sameCandle, type LiveBar, type LiveTrade } from "./live-bar";

// The same rhythm as the terminal's main chart: the whole window on open, after a reconnect, when
// the server announces changed history in it, and every 15 minutes; the newest bars and the
// session profile every minute; the forming candle's snapshot every 30 s; each candle read back
// 2.5 s after it closes; signals every 10 s.
const RECENT_REFRESH_MS = 60_000;
const RECENT_REFRESH_CANDLES = 3;
const FULL_RESYNC_MS = 15 * 60_000;
const CHANGED_RELOAD_DELAY_MS = 1_000;
const LIVE_SEED_MS = 30_000;
const LIVE_CANDLES = 2;
const BAR_CLOSE_DELAY_MS = 2_500;
const SIGNAL_REFRESH_MS = 10_000;
const MAX_BUFFERED_TRADES = 50_000;
const RECONNECT_MS = 3_000;

const utcSession = (start: number) => isoSeconds(Math.floor(start / 86_400_000) * 86_400_000);

/**
 * A live footprint for a chart beside the main one: bars, signals and feed gaps of one market,
 * interval and row size, with the forming candle built from streamed trades on top of a stored
 * snapshot (exactly as the main chart does). Live only; `enabled: false` stops all reading.
 */
export function useLiveFootprint({
  exchange,
  symbol,
  interval,
  intervalSeconds,
  aggregation,
  candles,
  trades,
  enabled,
  tuning = "",
}: {
  exchange: string;
  symbol: string;
  interval: string;
  intervalSeconds: number;
  aggregation: string;
  candles: number;
  /** Streamed trades of this market (other markets' batches are ignored). */
  trades: Channel<TradeBatch>;
  enabled: boolean;
  /** The signal thresholds (canonical tuning string, "" = the defaults). */
  tuning?: string;
}): { data: FootprintResponse | null; signals: OrderFlowSignal[]; gaps: FeedGap[]; failed: boolean } {
  const [data, setData] = useState<FootprintResponse | null>(null);
  const [signals, setSignals] = useState<OrderFlowSignal[]>([]);
  const [gaps, setGaps] = useState<FeedGap[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setData(null);
    setSignals([]);
    setGaps([]);
    setFailed(false);
    if (!enabled) return undefined;
    let active = true;
    const market = `${exchange}:${symbol}`;
    const stepUnits = decimalUnits(aggregation);
    let bar: LiveBar | null = null;
    // Trades streamed since the last snapshot, re-applied onto the next one.
    let buffered: LiveTrade[] = [];
    let fullInFlight = false;
    let seedInFlight = false;
    const closeTimers = new Map<number, number>();
    const getJson = (path: string, parameters: URLSearchParams) => apiJson(`${path}?${parameters.toString()}`, { cache: "no-store" });
    const base = (count: number) => new URLSearchParams({ exchange, symbol, interval, candles: String(count) });

    const fetchFootprint = async (count: number, sessions: boolean): Promise<FootprintResponse> => {
      const parameters = base(count);
      for (const [key, value] of Object.entries({ aggregation, session_timezone: "UTC", session_start_hour: "0", sessions: String(sessions) })) parameters.set(key, value);
      const result = await getJson("/api/v1/footprint", parameters);
      if (!isFootprintResponse(result)) throw new Error("unexpected footprint response");
      return result;
    };
    // Signals are optional: a failure keeps the chart and the signals it has.
    const loadSignals = async (count: number, replace: boolean) => {
      const parameters = base(count);
      parameters.set("aggregation", aggregation);
      if (tuning) parameters.set("tuning", tuning);
      try {
        const body = (await getJson("/api/v1/signals", parameters)) as { signals?: unknown; range?: { start?: string } };
        if (!active || !isSignalList(body.signals)) return;
        const incoming = body.signals;
        const windowStart = body.range?.start ?? "";
        setSignals((current) => (replace || !windowStart ? [...incoming].reverse() : mergeSignals(current, incoming, windowStart)));
      } catch (error) {
        failureMessage(error, "second chart signals");
      }
    };
    const loadGaps = async () => {
      try {
        const body = (await getJson("/api/v1/feed/gaps", base(candles))) as { gaps?: FeedGap[] };
        if (active && Array.isArray(body.gaps)) setGaps(body.gaps);
      } catch (error) {
        failureMessage(error, "second chart gaps");
      }
    };

    // Put the stream-built forming candle into the chart (only that candle changes).
    const publish = () => {
      if (!active || !bar) return;
      const forming = liveBarToFootprint(bar);
      setData((current) => (current ? { ...current, bars: mergeBars(current.bars, [forming], candles) } : current));
    };

    const loadFull = async () => {
      if (fullInFlight || document.hidden) return;
      fullInFlight = true;
      try {
        const result = await fetchFootprint(candles, true);
        if (!active) return;
        setData(result);
        setFailed(false);
        publish();
        void loadSignals(candles, true);
        void loadGaps();
      } catch (error) {
        if (!active) return;
        failureMessage(error, "second chart");
        setFailed(true);
      } finally {
        fullInFlight = false;
      }
    };

    // Read a candle back once it has closed: the stored numbers replace the streamed ones.
    const onBarClose = async () => {
      if (!active || document.hidden) return;
      try {
        const result = await fetchFootprint(LIVE_CANDLES, false);
        if (!active) return;
        setData((current) => (current ? { ...current, bars: mergeBars(current.bars, result.bars, candles) } : current));
        publish();
        await loadSignals(LIVE_CANDLES, false);
      } catch (error) {
        failureMessage(error, "second chart");
      }
    };
    const scheduleClose = (closing: LiveBar) => {
      if (closeTimers.has(closing.end)) return;
      closeTimers.set(closing.end, window.setTimeout(() => {
        closeTimers.delete(closing.end);
        void onBarClose();
      }, Math.max(0, closing.end - Date.now()) + BAR_CLOSE_DELAY_MS));
    };

    const loadSeed = async () => {
      if (!active || seedInFlight || document.hidden) return;
      seedInFlight = true;
      try {
        const body = await getJson("/api/v1/footprint/live", new URLSearchParams({ exchange, symbol, interval, aggregation, session_timezone: "UTC", session_start_hour: "0" }));
        if (!active) return;
        if (!isLiveSnapshot(body)) throw new Error("unexpected live footprint response");
        const next = liveBarFromSnapshot(body, stepUnits);
        // Trades streamed past the snapshot's watermark go on top of it.
        buffered = buffered.filter((item) => item.id > next.lastTradeId && item.time >= next.start);
        for (const item of buffered) addTrade(next, item);
        if (bar && bar.time === next.time && bar.lastTradeId === next.lastTradeId && !sameCandle(liveBarToFootprint(bar), liveBarToFootprint(next))) {
          console.warn("[live] second chart: streamed candle differed from storage");
        }
        bar = next;
        scheduleClose(bar);
        publish();
      } catch (error) {
        // Without a snapshot the chart still refreshes on the full reload and at each close.
        failureMessage(error, "second chart live candle");
      } finally {
        seedInFlight = false;
      }
    };

    const apply = (incoming: LiveTrade[]) => {
      let changed = false;
      for (const item of incoming) {
        buffered.push(item);
        if (!bar) continue;
        if (item.time >= bar.end) {
          // The stream was away for several candles: start again from a snapshot.
          if (item.time >= bar.end + 3 * intervalSeconds * 1000) {
            void loadSeed();
            continue;
          }
          while (item.time >= bar.end) {
            bar = nextLiveBar(bar, bar.end, utcSession(bar.end));
            scheduleClose(bar);
          }
          const start = bar.start;
          buffered = buffered.filter((kept) => kept.time >= start);
          changed = true;
        }
        if (addTrade(bar, item)) changed = true;
      }
      if (buffered.length > MAX_BUFFERED_TRADES) buffered = buffered.slice(-MAX_BUFFERED_TRADES);
      if (changed) publish();
    };
    const reload = async () => {
      await loadFull();
      await loadSeed();
    };
    // The newest bars (late trades, the last close) and the session profile, merged in.
    const refreshRecent = async () => {
      if (!active || document.hidden || fullInFlight) return;
      try {
        const result = await fetchFootprint(RECENT_REFRESH_CANDLES, true);
        if (!active) return;
        setData((current) => (current ? { ...current, bars: mergeBars(current.bars, result.bars, candles), session_profiles: result.session_profiles } : current));
        publish();
      } catch (error) {
        failureMessage(error, "second chart");
      }
    };
    let changedTimer = 0;
    const unsubscribe = trades.subscribe((batch) => {
      if (batch.market !== market) return;
      // Trades sent while the socket was away never arrive: read the window and candle again.
      if (batch.reconnected) void reload();
      // Stored history in the window changed (a backfill): reload it, once per burst of notices.
      if (batch.changed && changeTouchesWindow(batch.changed, Date.now() - candles * intervalSeconds * 1000)) {
        window.clearTimeout(changedTimer);
        changedTimer = window.setTimeout(() => void reload(), CHANGED_RELOAD_DELAY_MS);
      }
      if (batch.trades.length) apply(batch.trades);
    });
    const onVisibility = () => {
      if (!document.hidden) void reload();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void reload();
    const timers = [
      window.setInterval(() => void refreshRecent(), RECENT_REFRESH_MS),
      window.setInterval(() => void reload(), FULL_RESYNC_MS),
      window.setInterval(() => void loadSeed(), LIVE_SEED_MS),
      window.setInterval(() => !document.hidden && void loadSignals(LIVE_CANDLES, false), SIGNAL_REFRESH_MS),
    ];
    return () => {
      active = false;
      unsubscribe();
      timers.forEach((timer) => window.clearInterval(timer));
      closeTimers.forEach((timer) => window.clearTimeout(timer));
      window.clearTimeout(changedTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [exchange, symbol, interval, intervalSeconds, aggregation, candles, trades, enabled, tuning]);

  return { data, signals, gaps, failed };
}

/**
 * Trades of a market the main socket does not carry, from a trades-only socket (no book, no
 * alerts). Returns the channel they are published on; reconnects after 3 s.
 */
export function useTradesSocket(exchange: string, symbol: string, enabled: boolean): Channel<TradeBatch> {
  const [channel] = useState(() => new Channel<TradeBatch>());
  useEffect(() => {
    if (!enabled) return undefined;
    const market = `${exchange}:${symbol}`;
    let socket: WebSocket | null = null;
    let stopped = false;
    let retry = 0;
    let wasOffline = false;
    const take = (item: unknown, into: LiveTrade[]) => {
      if (!isTapeTrade(item)) return;
      try {
        const parsed = liveTrade(item);
        if (parsed) into.push(parsed);
      } catch {
        // A malformed number is skipped; the next snapshot of the candle includes the trade.
      }
    };
    const connect = () => {
      socket = new WebSocket(wsUrl(`/ws/market?symbol=${symbol}&exchange=${exchange}&trades_only=true`));
      socket.onopen = () => {
        if (wasOffline) channel.publish({ market, trades: [], reconnected: true });
        wasOffline = false;
      };
      socket.onmessage = (event) => {
        if (stopped) return;
        let incoming: unknown;
        try {
          incoming = JSON.parse(event.data);
        } catch {
          return;
        }
        const parsed: LiveTrade[] = [];
        const batch = incoming as { type?: string; items?: unknown[] };
        const items = batch.type === "batch" && Array.isArray(batch.items) ? batch.items : [incoming];
        for (const item of items) {
          if (isDataChanged(item)) channel.publish({ market, trades: [], changed: item });
          else take(item, parsed);
        }
        if (parsed.length) channel.publish({ market, trades: parsed.sort((left, right) => left.id - right.id) });
      };
      socket.onclose = () => {
        if (stopped) return;
        wasOffline = true;
        retry = window.setTimeout(connect, RECONNECT_MS);
      };
    };
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      socket?.close();
    };
  }, [exchange, symbol, enabled, channel]);
  return channel;
}
