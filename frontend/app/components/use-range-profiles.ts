"use client";

import { useEffect, useRef, useState } from "react";
import { apiJson, failureMessage } from "../lib/api";
import type { Drawing } from "./drawings";
import { parseRangeProfile, profileKey, profileSpan, type RangeProfile, type RangeProfileState } from "./range-profiles";

// A running range (its end not reached yet) is read again this often.
const LIVE_REFRESH_MS = 60_000;

/**
 * The profile of each range-profile drawing, by drawing id. Fetched at the chart's row size when a
 * drawing appears or changes; a finished range is cached for the session, a running one is read
 * again every minute, and a failed one is tried again after a minute.
 */
export function useRangeProfiles(drawings: readonly Drawing[] | null, exchange: string, symbol: string, rowSize: string): Map<string, RangeProfileState> {
  const [states, setStates] = useState<Map<string, RangeProfileState>>(() => new Map());
  const cache = useRef(new Map<string, RangeProfile>());
  // Failed spans, with when they failed: shown as errors, and tried again after LIVE_REFRESH_MS.
  const failures = useRef(new Map<string, { message: string; at: number }>());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    const profiles = (drawings ?? []).filter((drawing) => drawing.kind === "profile");
    const market = `${exchange}:${symbol}`;
    const wanted = profiles.map((drawing) => {
      const [start, end] = profileSpan(drawing.points);
      return { id: drawing.id, start, end, key: profileKey(market, rowSize, start, end) };
    });
    const current = () => new Map(wanted.map(({ id, key }): [string, RangeProfileState] => {
      const profile = cache.current.get(key);
      if (profile) return [id, { status: "ready", profile }];
      const failure = failures.current.get(key);
      return [id, failure ? { status: "error", message: failure.message } : { status: "loading" }];
    }));
    setStates(current());
    const due = wanted.filter(({ key }) => {
      const cached = cache.current.get(key);
      const failure = failures.current.get(key);
      if (failure && Date.now() - failure.at < LIVE_REFRESH_MS) return false;
      return !cached || !cached.complete;
    });
    // One request per distinct span.
    for (const { key, start, end } of new Map(due.map((item) => [item.key, item])).values()) {
      const parameters = new URLSearchParams({ exchange, symbol, aggregation: rowSize, start: new Date(start).toISOString(), end: new Date(end).toISOString() });
      apiJson(`/api/v1/profile?${parameters.toString()}`, { cache: "no-store" })
        .then((body) => {
          const profile = parseRangeProfile(body);
          if (profile) {
            cache.current.set(key, profile);
            failures.current.delete(key);
          } else failures.current.set(key, { message: "Unexpected response", at: Date.now() });
        })
        .catch((error: unknown) => failures.current.set(key, { message: failureMessage(error, "Range profile"), at: Date.now() }))
        .finally(() => {
          if (active) setStates(current());
        });
    }
    return () => {
      active = false;
    };
  }, [drawings, exchange, symbol, rowSize, tick]);

  return states;
}
