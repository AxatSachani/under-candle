/**
 * What links the terminal's charts without re-rendering the page: a tiny publish/subscribe
 * channel, used for streamed trades (so a second chart of the same market needs no socket of
 * its own) and for the crosshair (each chart redraws itself when the other one's moves).
 */

import type { DataChanged } from "./footprint-types";
import type { LiveTrade } from "./live-bar";

export class Channel<T> {
  private readonly listeners = new Set<(value: T) => void>();

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(value: T): void {
    for (const listener of this.listeners) listener(value);
  }
}

/**
 * Parsed trades of one market ("EXCHANGE:SYMBOL"), oldest first, as a socket batch delivers
 * them. `reconnected` marks the first batch after the socket was away (trades were missed);
 * `changed` announces stored history that changed (a backfill), for charts showing that span.
 */
export type TradeBatch = { market: string; trades: LiveTrade[]; reconnected?: boolean; changed?: DataChanged };

/**
 * The pointer's place on one chart: a moment, and a price that only another chart of the same
 * market draws (prices of different coins do not compare). `point: null` when it left the plot.
 */
export type CrosshairEvent = { source: string; point: { time: number; price: number; market: string } | null };
