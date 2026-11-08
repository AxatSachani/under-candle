"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useRef, useState, type ReactNode } from "react";

/** A grid whose cards share one moving spotlight: the border and surface glow under the pointer. */
export function SpotlightGrid({ children, className = "" }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      className={`s-spot-grid ${className}`}
      onPointerMove={(event) => {
        for (const card of Array.from(ref.current?.children ?? []) as HTMLElement[]) {
          const rect = card.getBoundingClientRect();
          card.style.setProperty("--sx", `${event.clientX - rect.left}px`);
          card.style.setProperty("--sy", `${event.clientY - rect.top}px`);
        }
      }}
    >
      {children}
    </div>
  );
}

const STAGES = [
  { key: "exchange", label: "Exchange", sub: "Binance USD-M", detail: "Public trade and diff-depth order-book streams. Every number on the chart starts here." },
  { key: "ingest", label: "Ingestion", sub: "snapshot + diffs", detail: "A local book kept from a REST snapshot plus every update, resynced on any gap; trades recovered by ID after a reconnect." },
  { key: "store", label: "Storage", sub: "ClickHouse · Postgres · Redis", detail: "Trades, per-minute rollups and book snapshots in ClickHouse; accounts and research in Postgres; live fan-out in Redis." },
  { key: "compute", label: "Computation", sub: "exact decimals", detail: "Footprint bars, imbalances, value areas, signals and backtests computed server-side with exact decimal arithmetic." },
  { key: "you", label: "Your screen", sub: "one origin · WebSocket", detail: "The app, the API and a WebSocket stream for the tape and book, behind one HTTPS gateway." },
];

/** The data pipeline as a live diagram: packets flow stage to stage; pick a stage for detail. */
export function Pipeline() {
  const [active, setActive] = useState(0);
  const reduce = useReducedMotion();
  return (
    <div className="s-pipe">
      <div className="s-pipe-track" role="tablist" aria-label="Pipeline stages">
        {STAGES.map((stage, index) => (
          <div key={stage.key} className="s-pipe-step">
            <button
              type="button"
              role="tab"
              aria-selected={active === index}
              aria-controls="pipe-detail"
              className={`s-pipe-node s-glass${active === index ? " on" : ""}`}
              onClick={() => setActive(index)}
              onPointerEnter={() => setActive(index)}
              onFocus={() => setActive(index)}
            >
              <span className="s-pipe-index">{String(index + 1).padStart(2, "0")}</span>
              <b>{stage.label}</b>
              <small>{stage.sub}</small>
            </button>
            {index < STAGES.length - 1 && (
              <span className="s-pipe-link" aria-hidden="true">
                {!reduce && [0, 1, 2].map((packet) => <i key={packet} style={{ animationDelay: `${packet * 0.6 + index * 0.2}s` }} />)}
              </span>
            )}
          </div>
        ))}
      </div>
      <div id="pipe-detail" role="tabpanel" className="s-pipe-detail s-glass" aria-live="polite">
        <AnimatePresence mode="wait">
          <motion.p key={active} initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.2 }}>
            <b>{STAGES[active].label}.</b> {STAGES[active].detail}
          </motion.p>
        </AnimatePresence>
      </div>
    </div>
  );
}
