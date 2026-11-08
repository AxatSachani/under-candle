"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Reveal, TiltCard, useOnScreen } from "./motion";
import { footprintCandles, heatColor, liquidityAt, midRow, rng, SAMPLE_SIGNALS } from "./sample-data";

export function Bento() {
  return (
    <section className="s-section" id="features" aria-labelledby="bento-title">
      <div className="s-container">
        <Reveal className="s-section-head">
          <p className="s-kicker">The terminal</p>
          <h2 id="bento-title" className="s-h2">Everything a tape reader needs. <span className="s-dim">Nothing that guesses.</span></h2>
          <p className="s-lead">Every panel is computed from recorded trades and the exchange order book. No estimated liquidation clusters. No repainting indicators.</p>
        </Reveal>
        <div className="s-bento">
          <TiltCard className="s-card s-glass b-footprint">
            <CardHead title="Footprint" text="Bid × ask volume per row, diagonal imbalances and the POC, live as the bar forms." />
            <MiniFootprint />
          </TiltCard>
          <TiltCard className="s-card s-glass b-heat">
            <CardHead title="Liquidity map" text="1,000 levels a side, every two seconds. Seven ways to read it." />
            <MiniHeat />
          </TiltCard>
          <TiltCard className="s-card s-glass b-signals">
            <CardHead title="Signal feed" text="Five order-flow patterns with the evidence behind each one." />
            <MiniSignals />
          </TiltCard>
          <TiltCard className="s-card s-glass b-ladder">
            <CardHead title="Depth ladder" text="Resting size and session volume at each price, walls outlined." />
            <MiniLadder />
          </TiltCard>
          <TiltCard className="s-card s-glass b-replay">
            <CardHead title="Replay" text="Rewind to any moment and play it back up to 300×. Drag to try." />
            <MiniReplay />
          </TiltCard>
          <TiltCard className="s-card s-glass b-alerts">
            <CardHead title="Alerts" text="Price and signal alerts, on screen and on your desktop." />
            <MiniAlerts />
          </TiltCard>
        </div>
      </div>
    </section>
  );
}

function CardHead({ title, text }: { title: string; text: string }) {
  return (
    <div className="s-card-head">
      <h3>{title}</h3>
      <p>{text}</p>
    </div>
  );
}

export function MiniFootprint() {
  const reduce = useReducedMotion();
  const [ref, visible] = useOnScreen<HTMLDivElement>();
  const base = useMemo(() => footprintCandles(5, 17), []);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (reduce || !visible) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 900);
    return () => window.clearInterval(timer);
  }, [reduce, visible]);
  const random = useMemo(() => rng(tick + 1), [tick]);
  return (
    <div className="s-mfp" ref={ref}>
      {base.map((candle, column) => (
        <div key={column} className="s-mfp-col">
          {candle.rows.slice(0, 10).map((row) => {
            // The forming (last) bar keeps trading.
            const live = column === base.length - 1;
            const bid = live ? Math.round((row.bid + random() * tick * 0.6) * 10) / 10 : row.bid;
            const ask = live ? Math.round((row.ask + random() * tick * 0.6) * 10) / 10 : row.ask;
            return (
              <div key={row.price} className={`s-mfp-row${row.poc ? " poc" : ""}`}>
                <span className={row.imbalance === "bid" ? "strong bid" : "bid"} style={{ "--a": Math.min(1, bid / 40) } as React.CSSProperties}>{bid}</span>
                <span className={row.imbalance === "ask" ? "strong ask" : "ask"} style={{ "--a": Math.min(1, ask / 40) } as React.CSSProperties}>{ask}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function MiniHeat() {
  const reduce = useReducedMotion();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ref, visible] = useOnScreen<HTMLDivElement>();
  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    const width = (element.width = 480);
    const height = (element.height = 200);
    const columns = 96;
    const rows = 40;
    let offset = 0.4;
    let frame = 0;
    const draw = () => {
      for (let x = 0; x < columns; x += 1) {
        for (let y = 0; y < rows; y += 1) {
          const value = liquidityAt(offset + (x / columns) * 0.25, (0.5 - y / rows) * 44);
          context.fillStyle = heatColor(value);
          context.fillRect((x * width) / columns, (y * height) / rows, width / columns + 1, height / rows + 1);
        }
      }
      context.strokeStyle = "#fff";
      context.lineWidth = 1.6;
      context.beginPath();
      for (let x = 0; x <= columns; x += 1) {
        const y = height / 2 - (midRow(offset + (x / columns) * 0.25) / 44) * height;
        if (x === 0) context.moveTo(0, y);
        else context.lineTo((x * width) / columns, y);
      }
      context.stroke();
    };
    const loop = () => {
      offset += 0.0006;
      draw();
      frame = requestAnimationFrame(loop);
    };
    draw();
    if (!reduce && visible) frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [reduce, visible]);
  return (
    <div className="s-mheat" ref={ref}>
      <canvas ref={canvas} />
    </div>
  );
}

export function MiniLadder() {
  const reduce = useReducedMotion();
  const [ref, visible] = useOnScreen<HTMLDivElement>();
  const [seed, setSeed] = useState(1);
  useEffect(() => {
    if (reduce || !visible) return;
    const timer = window.setInterval(() => setSeed((value) => value + 1), 700);
    return () => window.clearInterval(timer);
  }, [reduce, visible]);
  const random = rng(seed);
  const rows = Array.from({ length: 11 }, (_, index) => {
    const price = 75_850 - index * 10;
    const ask = index < 5 ? 10 + random() * 60 + (index === 1 ? 50 : 0) : 0;
    const bid = index > 5 ? 10 + random() * 60 + (index === 8 ? 55 : 0) : 0;
    return { price, ask, bid, mid: index === 5 };
  });
  return (
    <div className="s-ladder" ref={ref}>
      {rows.map((row) => (
        <div key={row.price} className={`s-ladder-row${row.mid ? " mid" : ""}`}>
          <span className="b">{row.bid ? <i style={{ width: `${Math.min(100, row.bid)}%` }} className={row.bid > 90 ? "wall" : ""} /> : null}{row.bid ? row.bid.toFixed(1) : ""}</span>
          <b>{row.price.toLocaleString("en-US")}</b>
          <span className="a">{row.ask ? <i style={{ width: `${Math.min(100, row.ask)}%` }} className={row.ask > 90 ? "wall" : ""} /> : null}{row.ask ? row.ask.toFixed(1) : ""}</span>
        </div>
      ))}
    </div>
  );
}

export function MiniSignals() {
  const reduce = useReducedMotion();
  const [ref, visible] = useOnScreen<HTMLDivElement>();
  const [start, setStart] = useState(0);
  useEffect(() => {
    if (reduce || !visible) return;
    const timer = window.setInterval(() => setStart((value) => (value + 1) % SAMPLE_SIGNALS.length), 2200);
    return () => window.clearInterval(timer);
  }, [reduce, visible]);
  const shown = [0, 1, 2].map((offset) => SAMPLE_SIGNALS[(start + offset) % SAMPLE_SIGNALS.length]);
  return (
    <div className="s-msig" ref={ref}>
      <AnimatePresence initial={false} mode="popLayout">
        {shown.map((signal) => (
          <motion.div key={signal.kind} layout className="s-msig-row" initial={{ opacity: 0, y: -16, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 16 }} transition={{ duration: 0.4 }}>
            <i className={`s-chip ${signal.direction === "bullish" ? "bull" : "bear"}`}>{signal.letter}</i>
            <div>
              <b>{signal.kind} <em>@ {signal.price}</em></b>
              <span>{signal.text}</span>
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

const REPLAY_SPEEDS = [10, 60, 300];
const REPLAY_FIRST = 4;
const REPLAY_LAST = 39;

/** A small replay: play/pause steps the bars forward, the speed chip cycles, the slider scrubs. */
export function MiniReplay() {
  const random = useMemo(() => rng(31), []);
  const bars = useMemo(() => {
    let price = 60;
    return Array.from({ length: REPLAY_LAST + 1 }, () => {
      const open = price;
      price = Math.max(10, Math.min(110, price + (random() - 0.5) * 16));
      return { open, close: price, high: Math.max(open, price) + random() * 6, low: Math.min(open, price) - random() * 6 };
    });
  }, [random]);
  const [ref, visible] = useOnScreen<HTMLDivElement>();
  const [at, setAt] = useState(28);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const seconds = 14 * 3600 + 5 * 60 + at * 300;
  const clock = `${String(Math.floor(seconds / 3600)).padStart(2, "0")}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}`;

  // One bar per tick; faster speeds tick sooner. Stops at the last bar and pauses off screen.
  useEffect(() => {
    if (!playing || !visible) return;
    const timer = window.setInterval(() => {
      setAt((value) => {
        if (value >= REPLAY_LAST) {
          setPlaying(false);
          return value;
        }
        return value + 1;
      });
    }, [700, 260, 90][speed]);
    return () => window.clearInterval(timer);
  }, [playing, visible, speed]);

  const toggle = () => {
    if (!playing && at >= REPLAY_LAST) setAt(REPLAY_FIRST);
    setPlaying((value) => !value);
  };

  return (
    <div ref={ref} className="s-replay">
      <svg viewBox="0 0 400 120" aria-hidden="true">
        {bars.slice(0, at + 1).map((bar, index) => {
          const x = 6 + index * 9.7;
          const y = (value: number) => 116 - value;
          const up = bar.close >= bar.open;
          return (
            <g key={index}>
              <line x1={x + 3} x2={x + 3} y1={y(bar.high)} y2={y(bar.low)} stroke={up ? "#22e39b" : "#ff5c70"} strokeWidth="1" />
              <rect x={x} y={y(Math.max(bar.open, bar.close))} width="6" height={Math.max(1.5, Math.abs(bar.close - bar.open))} fill={up ? "#16c784" : "#ef4458"} rx="1" />
            </g>
          );
        })}
      </svg>
      <div className="s-replay-bar">
        <button type="button" className="s-replay-play" onClick={toggle} aria-label={playing ? "Pause replay" : "Play replay"} aria-pressed={playing}>
          {playing ? (
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 3h3v10H4zM9 3h3v10H9z" fill="currentColor" /></svg>
          ) : (
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4.5 2.5v11l9-5.5z" fill="currentColor" /></svg>
          )}
        </button>
        <span className="s-replay-clock s-num">{clock}</span>
        <input type="range" min={REPLAY_FIRST} max={REPLAY_LAST} value={at} onChange={(event) => setAt(Number(event.target.value))} aria-label="Replay position" aria-valuetext={clock} />
        <button type="button" className="s-replay-speed" onClick={() => setSpeed((value) => (value + 1) % REPLAY_SPEEDS.length)} aria-label={`Replay speed ${REPLAY_SPEEDS[speed]}×, change speed`}>
          {REPLAY_SPEEDS[speed]}×
        </button>
      </div>
    </div>
  );
}

export function MiniAlerts() {
  const reduce = useReducedMotion();
  const [ref, visible] = useOnScreen<HTMLDivElement>();
  const alerts = [
    { title: "Price alert", text: "BTCUSDT crossed 75,800.0", tone: "gold" },
    { title: "Signal alert", text: "Absorption · bullish @ 75,300 (5m)", tone: "cyan" },
    { title: "Signal alert", text: "Liquidity sweep · bearish @ 76,180", tone: "red" },
  ];
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (reduce || !visible) return;
    const timer = window.setInterval(() => setIndex((value) => (value + 1) % alerts.length), 2600);
    return () => window.clearInterval(timer);
  }, [reduce, visible, alerts.length]);
  const alert = alerts[index];
  return (
    <div className="s-malerts" ref={ref}>
      <AnimatePresence mode="wait">
        <motion.div key={index} className={`s-toast ${alert.tone}`} initial={{ opacity: 0, x: 40, scale: 0.95 }} animate={{ opacity: 1, x: 0, scale: 1 }} exit={{ opacity: 0, x: -30 }} transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}>
          <b>{alert.title}</b>
          <span>{alert.text}</span>
        </motion.div>
      </AnimatePresence>
      <div className="s-toast ghost" aria-hidden="true" />
    </div>
  );
}
