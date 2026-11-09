/**
 * Live feed health, measured in the browser: exchange → screen latency, trades per second,
 * buy/sell flow and the age of the last trade.
 *
 * Latency compares each trade's exchange time with "now" on the server's clock, not the
 * browser's: a laptop clock is often hundreds of milliseconds off. The offset to the server is
 * measured NTP style (`clockOffset`); the server itself keeps NTP time, as Binance does.
 */

export type ClockSample = { sent: number; received: number; server: number };
export type ClockOffset = { offset: number; error: number };

/** Server clock minus browser clock, from the sample with the shortest round trip (± half of it). */
export function clockOffset(samples: ClockSample[]): ClockOffset | null {
  let best: ClockSample | null = null;
  for (const sample of samples) {
    if (!Number.isFinite(sample.server) || sample.received < sample.sent) continue;
    if (!best || sample.received - sample.sent < best.received - best.sent) best = sample;
  }
  if (!best) return null;
  return { offset: best.server - (best.sent + best.received) / 2, error: (best.received - best.sent) / 2 };
}

/** Rates and the latency median are taken over this trailing window. */
export const HEALTH_WINDOW_MS = 10_000;
// Enough for BTCUSDT's busiest seconds over the window; older samples are dropped first.
const MAX_LATENCY_SAMPLES = 5_000;

type FlowSample = { at: number; count: number; buy: number; sell: number };
type HealthTrade = { event_time: string; quantity: string; aggressor_side: "BUY" | "SELL" };

export type HealthSnapshot = {
  /** Median exchange → screen delay over the window, ms; null until the clock is measured. */
  latency: number | null;
  /** How far the clock offset can be wrong, ms (half the best round trip). */
  clockError: number | null;
  /** Time since the newest trade's exchange time, ms. */
  lastTradeAge: number | null;
  tradesPerSecond: number | null;
  /** Share of traded quantity bought by aggressors over the window, 0..1. */
  buyShare: number | null;
  reconnects: number;
  connectedFor: number | null;
};

export class FeedHealth {
  private clock: ClockOffset | null = null;
  private latencies: { at: number; value: number }[] = [];
  private flow: FlowSample[] = [];
  private lastEvent: number | null = null;
  private since: number | null = null;
  private connectedAt: number | null = null;
  reconnects = 0;

  setClock(clock: ClockOffset | null) {
    if (clock) this.clock = clock;
  }

  connected(now = Date.now()) {
    if (this.connectedAt === null && this.since !== null) this.reconnects += 1;
    this.connectedAt = now;
    this.since ??= now;
  }

  disconnected() {
    this.connectedAt = null;
  }

  /** A new market: its numbers start again; the clock offset stays. */
  reset() {
    this.latencies = [];
    this.flow = [];
    this.lastEvent = null;
    this.since = this.connectedAt = null;
    this.reconnects = 0;
  }

  record(trades: HealthTrade[], now = Date.now()) {
    const sample: FlowSample = { at: now, count: 0, buy: 0, sell: 0 };
    for (const trade of trades) {
      const event = Date.parse(trade.event_time);
      const quantity = Number(trade.quantity);
      if (!Number.isFinite(event) || !Number.isFinite(quantity)) continue;
      sample.count += 1;
      if (trade.aggressor_side === "BUY") sample.buy += quantity;
      else sample.sell += quantity;
      if (this.lastEvent === null || event > this.lastEvent) this.lastEvent = event;
      if (this.clock) this.latencies.push({ at: now, value: now + this.clock.offset - event });
    }
    if (sample.count) this.flow.push(sample);
    if (this.latencies.length > MAX_LATENCY_SAMPLES) this.latencies.splice(0, this.latencies.length - MAX_LATENCY_SAMPLES);
    this.prune(now);
  }

  snapshot(now = Date.now()): HealthSnapshot {
    this.prune(now);
    const values = this.latencies.map((item) => item.value).sort((left, right) => left - right);
    const middle = values.length >> 1;
    const latency = !values.length ? null : values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
    let count = 0;
    let buy = 0;
    let sell = 0;
    for (const item of this.flow) {
      count += item.count;
      buy += item.buy;
      sell += item.sell;
    }
    // Right after connecting the window is not full yet: divide by the time actually covered.
    const covered = this.since === null ? 0 : Math.min(HEALTH_WINDOW_MS, now - this.since);
    return {
      latency: latency === null ? null : Math.max(0, latency),
      clockError: this.clock?.error ?? null,
      lastTradeAge: this.lastEvent === null ? null : Math.max(0, now + (this.clock?.offset ?? 0) - this.lastEvent),
      tradesPerSecond: covered >= 1_000 ? count / (covered / 1_000) : null,
      buyShare: buy + sell > 0 ? buy / (buy + sell) : null,
      reconnects: this.reconnects,
      connectedFor: this.connectedAt === null ? null : now - this.connectedAt,
    };
  }

  private prune(now: number) {
    const cutoff = now - HEALTH_WINDOW_MS;
    let drop = 0;
    while (drop < this.latencies.length && this.latencies[drop].at < cutoff) drop += 1;
    if (drop) this.latencies.splice(0, drop);
    drop = 0;
    while (drop < this.flow.length && this.flow[drop].at < cutoff) drop += 1;
    if (drop) this.flow.splice(0, drop);
  }
}

/** Time a few requests to the server clock, one after another, and keep the best estimate. */
export async function measureClock(readServerMs: () => Promise<number>, samples = 5): Promise<ClockOffset | null> {
  const taken: ClockSample[] = [];
  for (let index = 0; index < samples; index += 1) {
    const sent = Date.now();
    try {
      const server = await readServerMs();
      taken.push({ sent, received: Date.now(), server });
    } catch {
      // One failed request is skipped; the others still give an estimate.
    }
  }
  return clockOffset(taken);
}
