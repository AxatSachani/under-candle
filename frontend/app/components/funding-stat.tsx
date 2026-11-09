"use client";

import { useEffect, useState } from "react";
import type { Channel } from "./chart-link";
import { basisPercent, fundingCountdown, type LiveDerivatives } from "./derivatives-data";
import { HELP } from "./help-text";

const priceFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 });
// Open interest is a large number of coins: grouped, whole units (or two decimals below 100).
const interestText = (value: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: value < 100 ? 2 : 0 }).format(value);
const percent = (value: number, digits: number) => `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;

/**
 * The header's funding cell: rate, time to the next settlement, basis and open interest. Live, it
 * follows the stream (once a second; only this cell re-renders); in a replay it shows `fallback`,
 * the readings at the replay clock.
 */
export function FundingStat({ live, fallback, replaying, asset }: { live: Channel<LiveDerivatives>; fallback: LiveDerivatives | null; replaying: boolean; asset: string }) {
  const [latest, setLatest] = useState<LiveDerivatives | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setLatest(null);
    return live.subscribe(setLatest);
  }, [live]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const shown = replaying ? fallback : latest ?? fallback;
  const basis = shown ? basisPercent(shown.mark, shown.index) : null;
  const detail = shown
    ? `Mark ${priceFormat.format(shown.mark)} · index ${priceFormat.format(shown.index)} · basis ${percent(basis ?? 0, 3)}` +
      (shown.openInterest !== null ? ` · open interest ${interestText(shown.openInterest)} ${asset}` : "") +
      ` · next funding ${new Date(shown.nextFunding).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`
    : "Waiting for the mark price stream.";
  return (
    <div data-tip-title={HELP.funding[0]} data-tip={`${HELP.funding[1]} ${detail}`}>
      <label>{replaying ? "Funding · OI (replay)" : "Funding · OI"}</label>
      <b>
        {shown ? (
          <>
            <span className={shown.funding > 0 ? "green" : shown.funding < 0 ? "red" : ""}>{percent(shown.funding * 100, 4)}</span>
            {!replaying && ` · ${fundingCountdown(shown.nextFunding, now)}`}
            {shown.openInterest !== null && ` · ${interestText(shown.openInterest)}`}
          </>
        ) : "—"}
      </b>
    </div>
  );
}
