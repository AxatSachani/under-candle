"use client";

import { memo, useEffect, useRef } from "react";
import { SIGNAL_LABELS, signalKey } from "./footprint-data";
import type { OrderFlowSignal, SignalKind } from "./footprint-types";
import { SIGNAL_HELP } from "./help-text";

const KINDS = Object.keys(SIGNAL_LABELS) as SignalKind[];
const timeFormat = new Intl.DateTimeFormat([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const priceFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

const AGREEMENT_TEXT: Record<string, string> = { with: "with HTF", against: "against HTF", neutral: "HTF flat", unknown: "HTF n/a" };

/** Newest-first list of order-flow signals; clicking one centres the chart on it. */
export const SignalList = memo(function SignalList({
  signals,
  kinds,
  onToggleKind,
  onFocus,
  selectedKey,
}: {
  signals: OrderFlowSignal[];
  kinds: SignalKind[];
  onToggleKind: (kind: SignalKind) => void;
  onFocus: (signal: OrderFlowSignal) => void;
  selectedKey: string | null;
}) {
  const visible = signals.filter((signal) => kinds.includes(signal.kind));
  const bodyRef = useRef<HTMLDivElement>(null);
  // Keep the signal selected on the chart in view.
  useEffect(() => {
    if (!selectedKey) return;
    bodyRef.current?.querySelector(`[data-key="${CSS.escape(selectedKey)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);
  return (
    <div className="signal-list">
      <div className="signal-filters" role="group" aria-label="Signal types">
        {KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={kinds.includes(kind)}
            className={kinds.includes(kind) ? "active" : ""}
            data-tip-title={SIGNAL_LABELS[kind].name}
            data-tip={`${SIGNAL_HELP[kind]} Click to show or hide.`}
            onClick={() => onToggleKind(kind)}
          >
            <b>{SIGNAL_LABELS[kind].letter}</b> {SIGNAL_LABELS[kind].name}
          </button>
        ))}
      </div>
      <div className="signal-body" role="list" ref={bodyRef}>
        {visible.map((signal) => (
          <button
            key={signalKey(signal)}
            data-key={signalKey(signal)}
            type="button"
            role="listitem"
            aria-current={signalKey(signal) === selectedKey ? "true" : undefined}
            className={`signal-row ${signal.direction}${signal.provisional ? " provisional" : ""}${signalKey(signal) === selectedKey ? " selected" : ""}`}
            onClick={() => onFocus(signal)}
          >
            <span className="signal-badge">{SIGNAL_LABELS[signal.kind].letter}</span>
            <span className="signal-main">
              <span className="signal-head">
                <b>{SIGNAL_LABELS[signal.kind].name}</b>
                <span className="signal-direction">{signal.direction === "bullish" ? "▲ bullish" : "▼ bearish"}</span>
                <span>{priceFormat.format(Number(signal.price))}</span>
              </span>
              <span className="signal-summary">{signal.summary}</span>
              <span className="signal-tags">
                <span>{timeFormat.format(new Date(signal.time))}</span>
                {signal.mtf && <span className={`tag ${signal.mtf.flow_agreement}`}>{AGREEMENT_TEXT[signal.mtf.flow_agreement]}</span>}
                {signal.book?.available && signal.book.wall && <span className="tag wall">book wall</span>}
                {signal.provisional && <span className="tag provisional">provisional</span>}
              </span>
            </span>
          </button>
        ))}
        {!visible.length && <p className="empty">No signals of the selected types in the loaded range.</p>}
      </div>
      <footer>Descriptive order-flow signals from executed trades and recorded books. Not trading advice or a forecast.</footer>
    </div>
  );
});
