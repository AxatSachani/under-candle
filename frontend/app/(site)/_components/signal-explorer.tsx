"use client";

import { AnimatePresence, motion, useReducedMotion, useSpring, useTransform, type MotionValue } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Reveal } from "./motion";

type Bar = [open: number, close: number, high: number, low: number];
type Mark = { bar: number; price: number; kind: "ring" | "line" | "zone"; color: string; label: string; to?: number };

/** Each signal: the detector's actual rules plus an illustrative bar sequence that triggers it. */
const SIGNALS: { key: string; letter: string; name: string; direction: "bullish" | "bearish"; summary: string; rules: string[]; bars: Bar[]; marks: Mark[] }[] = [
  {
    key: "absorption", letter: "A", name: "Absorption", direction: "bullish",
    summary: "Heavy aggressive volume at an extreme that failed to move price through it.",
    rules: ["The bar makes the lowest low of the previous 10 bars", "In its bottom 25%, one row carries ≥ 2.5× the bar's average row volume", "That row is ≥ 60% aggressive selling", "The bar closes ≥ 40% of its range off the low"],
    bars: [[90, 80, 94, 76], [80, 70, 84, 66], [70, 58, 72, 52], [58, 48, 60, 40], [46, 62, 64, 30], [62, 70, 74, 58], [70, 82, 86, 66], [82, 90, 96, 78]],
    marks: [{ bar: 4, price: 33, kind: "ring", color: "#22e39b", label: "256 BTC absorbed" }],
  },
  {
    key: "exhaustion", letter: "E", name: "Exhaustion", direction: "bearish",
    summary: "Aggression fading into the extreme of a bar: the push runs out of buyers.",
    rules: ["The bar makes the highest high of the previous 10 bars", "Aggressive buying falls over the top 3 rows toward the high", "The top row's buying is ≤ 10% of the bar's largest buying row"],
    bars: [[30, 42, 46, 26], [42, 54, 58, 40], [54, 66, 70, 50], [66, 76, 80, 62], [76, 80, 96, 72], [80, 70, 84, 66], [70, 60, 74, 56], [60, 52, 64, 48]],
    marks: [{ bar: 4, price: 95, kind: "ring", color: "#ff5c70", label: "0.4 BTC on the top row" }],
  },
  {
    key: "trapped", letter: "T", name: "Trapped traders", direction: "bullish",
    summary: "Aggressive sellers stacked low in a bar, then price closes back through their zone.",
    rules: ["A bar in the last 3 has a stacked sell imbalance in the lower half of its range", "This bar is the first to close above that zone", "Reported on the confirming bar"],
    bars: [[80, 70, 84, 66], [70, 50, 72, 44], [50, 56, 60, 46], [56, 74, 78, 54], [74, 82, 86, 70], [82, 88, 92, 78], [88, 84, 94, 80], [84, 92, 98, 82]],
    marks: [{ bar: 1, price: 50, kind: "zone", color: "#ff5c70", label: "Stacked selling", to: 3 }, { bar: 3, price: 74, kind: "ring", color: "#22e39b", label: "Closed above the zone" }],
  },
  {
    key: "sweep", letter: "S", name: "Liquidity sweep", direction: "bearish",
    summary: "Price runs beyond a swing extreme and takes the stops resting there. Then it closes back inside.",
    rules: ["The bar's high exceeds the highest high of the previous 20 bars", "The bar closes back below that prior high"],
    bars: [[50, 66, 70, 46], [66, 60, 72, 56], [60, 68, 70, 58], [68, 62, 71, 58], [62, 66, 69, 60], [66, 60, 86, 58], [60, 50, 62, 46], [50, 44, 54, 40]],
    marks: [{ bar: 1, price: 72, kind: "line", color: "#f5c542", label: "Prior high · stops above", to: 5 }, { bar: 5, price: 84, kind: "ring", color: "#ff5c70", label: "Swept and rejected" }],
  },
  {
    key: "divergence", letter: "D", name: "Delta divergence", direction: "bullish",
    summary: "A new extreme made against the order flow: the push lacks aggressive participation.",
    rules: ["The bar makes a low below the previous 20 bars' lowest low", "Its delta is positive by ≥ 10% of the bar's volume", "Evidence notes whether session CVD confirms"],
    bars: [[80, 66, 84, 62], [66, 56, 70, 50], [56, 62, 66, 52], [62, 52, 64, 46], [52, 58, 60, 38], [58, 70, 72, 56], [70, 78, 82, 68], [78, 86, 90, 76]],
    marks: [{ bar: 4, price: 39, kind: "ring", color: "#22e39b", label: "New low · delta +18%" }],
  },
];

const COUNT = SIGNALS.length;
/** Signed distance from the front position, wrapped so the ring has no ends. */
const wrap = (distance: number) => ((((distance + COUNT / 2) % COUNT) + COUNT) % COUNT) - COUNT / 2;
const x = (bar: number) => 30 + bar * 44;
const y = (price: number) => 230 - price * 2;

/**
 * The five signals on a 3D carousel (cover-flow): neighbours fan out to the sides, turned and
 * set back in depth. Drag it, use the arrow keys or pick a tab; it wraps around. The card in
 * front plays its example; its detection rules sit beside it.
 */
export function SignalExplorer() {
  const reduce = useReducedMotion();
  const [turn, setTurn] = useState(0); // whole steps, unbounded so the ring takes the short way
  const selected = ((turn % SIGNALS.length) + SIGNALS.length) % SIGNALS.length;
  const signal = SIGNALS[selected];
  const position = useSpring(0, { stiffness: 140, damping: 22 });
  const drag = useRef<{ x: number; start: number } | null>(null);
  useEffect(() => (reduce ? position.jump(turn) : position.set(turn)), [turn, position, reduce]);

  const pick = (index: number) => {
    // Shortest rotation from the current card to `index`.
    let delta = index - selected;
    if (delta > COUNT / 2) delta -= COUNT;
    if (delta < -COUNT / 2) delta += COUNT;
    setTurn((value) => value + delta);
  };

  return (
    <section className="s-section" id="signals" aria-labelledby="signals-title">
      <div className="s-container">
        <Reveal className="s-section-head">
          <p className="s-kicker">Order-flow signals</p>
          <h2 id="signals-title" className="s-h2">Explicit rules. <span className="s-grad">Evidence you can check.</span></h2>
          <p className="s-lead">Every signal is detected on closed bars with published rules and stores the numbers that triggered it. Spin the ring to see what each one looks for.</p>
        </Reveal>
        <div className="s-ring-layout">
          <div
            className="s-ring-stage"
            tabIndex={0}
            role="group"
            aria-roledescription="carousel"
            aria-label="Signal examples. Use the arrow keys to rotate."
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") setTurn((value) => value + 1);
              if (event.key === "ArrowLeft") setTurn((value) => value - 1);
            }}
            onPointerDown={(event) => {
              drag.current = { x: event.clientX, start: position.get() };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!drag.current) return;
              position.jump(drag.current.start - (event.clientX - drag.current.x) / 240);
            }}
            onPointerUp={() => {
              if (!drag.current) return;
              drag.current = null;
              const nearest = Math.round(position.get());
              if (nearest === turn) position.set(turn);
              setTurn(nearest);
            }}
          >
            <div className="s-ring">
              {SIGNALS.map((item, index) => (
                <RingCard key={item.key} index={index} position={position} on={index === selected}>
                  <div className="s-ring-card-head">
                    <i className={`s-chip ${item.direction === "bullish" ? "bull" : "bear"}`}>{item.letter}</i>
                    {item.name}
                    <span className={`s-badge ${item.direction}`}>{item.direction}</span>
                  </div>
                  <SignalChart key={index === selected ? `${item.key}-on` : item.key} signal={item} play={index === selected && !reduce} />
                </RingCard>
              ))}
            </div>
            <span className="s-ring-hint" aria-hidden="true">Drag to spin</span>
          </div>

          <div className="s-ring-detail">
            <div className="s-explorer-tabs" role="tablist" aria-label="Signal kinds">
              {SIGNALS.map((item, index) => (
                <button key={item.key} type="button" role="tab" id={`tab-${item.key}`} aria-selected={index === selected} aria-controls="signal-panel" className={index === selected ? "active" : ""} onClick={() => pick(index)}>
                  <i className={`s-chip ${item.direction === "bullish" ? "bull" : "bear"}`}>{item.letter}</i>
                  {item.name}
                  {index === selected && <motion.span layoutId="s-tab-pill" className="s-tab-pill" transition={{ type: "spring", stiffness: 380, damping: 32 }} />}
                </button>
              ))}
            </div>
            <div id="signal-panel" role="tabpanel" aria-labelledby={`tab-${signal.key}`} className="s-ring-panel s-glass">
              <AnimatePresence mode="wait">
                <motion.div key={signal.key} initial={reduce ? false : { opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.25 }}>
                  <h3>{signal.name}</h3>
                  <p>{signal.summary}</p>
                  <ul className="s-rules">
                    {signal.rules.map((rule, index) => (
                      <motion.li key={rule} initial={reduce ? false : { opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.06 * index + 0.1 }}>
                        <span>{index + 1}</span>
                        {rule}
                      </motion.li>
                    ))}
                  </ul>
                </motion.div>
              </AnimatePresence>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/** One card, placed from its distance to the front: sideways, back in depth, turned inward. */
function RingCard({ index, position, on, children }: { index: number; position: MotionValue<number>; on: boolean; children: React.ReactNode }) {
  const transform = useTransform(position, (value) => {
    const distance = wrap(index - value);
    return `translateX(${distance * 64}%) translateZ(${-Math.abs(distance) * 190}px) rotateY(${-distance * 38}deg)`;
  });
  const opacity = useTransform(position, (value) => Math.max(0, 1 - Math.abs(wrap(index - value)) * 0.38));
  const zIndex = useTransform(position, (value) => 10 - Math.round(Math.abs(wrap(index - value)) * 2));
  return (
    <motion.div className={`s-ring-card s-glass${on ? " on" : ""}`} style={{ transform, opacity, zIndex }} aria-hidden={!on}>
      {children}
    </motion.div>
  );
}

/** The example chart for one signal; `play` animates the bars and marks in. */
function SignalChart({ signal, play }: { signal: (typeof SIGNALS)[number]; play: boolean }) {
  const from = <T,>(value: T) => (play ? value : false);
  return (
    <svg viewBox="0 0 380 240" role="img" aria-label={`${signal.name} example chart`} className="s-ring-chart">
      {[40, 80, 120, 160, 200].map((line) => <line key={line} x1="0" x2="380" y1={line} y2={line} stroke="rgba(255,255,255,0.05)" />)}
      {signal.marks.filter((mark) => mark.kind === "zone").map((mark) => (
        <motion.rect key={mark.label} x={x(mark.bar) - 14} width={x(mark.to ?? mark.bar) - x(mark.bar) + 28} y={y(mark.price + 2)} height="16" rx="3" fill="rgba(255,92,112,0.16)" stroke="rgba(255,92,112,0.6)" strokeDasharray="3 3" initial={from({ scaleX: 0 })} animate={{ scaleX: 1 }} style={{ transformOrigin: `${x(mark.bar)}px 0px` }} transition={{ delay: 0.3, duration: 0.6 }} />
      ))}
      {signal.bars.map(([open, close, high, low], index) => {
        const up = close >= open;
        return (
          <motion.g key={index} initial={from({ opacity: 0, y: 14 })} animate={{ opacity: 1, y: 0 }} transition={{ delay: index * 0.06, duration: 0.4 }}>
            <line x1={x(index)} x2={x(index)} y1={y(high)} y2={y(low)} stroke={up ? "#22e39b" : "#ff5c70"} strokeWidth="1.6" />
            <rect x={x(index) - 10} y={y(Math.max(open, close))} width="20" height={Math.max(3, Math.abs(close - open) * 2)} rx="2.5" fill={up ? "#16c784" : "#ef4458"} />
          </motion.g>
        );
      })}
      {signal.marks.map((mark, index) => {
        if (mark.kind === "line") {
          return <motion.line key={mark.label} x1={x(mark.bar)} x2={x(mark.to ?? mark.bar) + 20} y1={y(mark.price)} y2={y(mark.price)} stroke={mark.color} strokeDasharray="5 4" strokeWidth="1.5" initial={from({ pathLength: 0 })} animate={{ pathLength: 1 }} transition={{ delay: 0.5, duration: 0.7 }} />;
        }
        if (mark.kind === "ring") {
          return (
            <g key={mark.label}>
              <motion.circle cx={x(mark.bar)} cy={y(mark.price)} r="16" fill="none" stroke={mark.color} strokeWidth="2" initial={from({ scale: 0 })} animate={{ scale: 1 }} transition={{ delay: 0.6 + index * 0.2, type: "spring", stiffness: 260, damping: 14 }} style={{ transformOrigin: `${x(mark.bar)}px ${y(mark.price)}px` }} />
              {play && <motion.circle cx={x(mark.bar)} cy={y(mark.price)} r="16" fill="none" stroke={mark.color} strokeWidth="1.2" animate={{ scale: [1, 2], opacity: [0.6, 0] }} transition={{ delay: 1.1, duration: 1.6, repeat: Infinity }} style={{ transformOrigin: `${x(mark.bar)}px ${y(mark.price)}px` }} />}
            </g>
          );
        }
        return null;
      })}
      {signal.marks.map((mark, index) => (
        <motion.text key={`${mark.label}-text`} x={Math.min(300, x(mark.kind === "line" ? (mark.to ?? mark.bar) : mark.bar) + 22)} y={y(mark.price) + (mark.kind === "line" ? -8 : 4)} fill={mark.color} fontSize="11" fontWeight="600" fontFamily="var(--font-mono)" initial={from({ opacity: 0 })} animate={{ opacity: 1 }} transition={{ delay: 0.9 + index * 0.2 }}>
          {mark.label}
        </motion.text>
      ))}
    </svg>
  );
}
