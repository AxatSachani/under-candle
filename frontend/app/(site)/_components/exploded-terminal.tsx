"use client";

import { motion, useMotionValueEvent, useReducedMotion, useScroll, useSpring, useTransform, type MotionValue } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bento, MiniAlerts, MiniFootprint, MiniHeat, MiniLadder, MiniReplay, MiniSignals } from "./bento";
import { Reveal } from "./motion";

const PANELS: { key: string; area: string; lift: number; title: string; text: string; mini: ReactNode }[] = [
  { key: "footprint", area: "fp", lift: 150, title: "Footprint", text: "Bid × ask volume per row, diagonal imbalances and the POC, live as the bar forms.", mini: <MiniFootprint /> },
  { key: "heat", area: "heat", lift: 90, title: "Liquidity map", text: "1,000 levels a side, every two seconds, in seven styles.", mini: <MiniHeat /> },
  { key: "ladder", area: "lad", lift: 60, title: "Depth ladder", text: "Resting size and session volume at each price, walls outlined.", mini: <MiniLadder /> },
  { key: "signals", area: "sig", lift: 200, title: "Signal feed", text: "Five order-flow patterns with the evidence behind each one.", mini: <MiniSignals /> },
  { key: "replay", area: "rep", lift: 120, title: "Replay", text: "Rewind to any moment and play it back up to 300×.", mini: <MiniReplay /> },
  { key: "alerts", area: "alr", lift: 170, title: "Alerts", text: "Price and signal alerts, on screen and on your desktop.", mini: <MiniAlerts /> },
];

/**
 * The terminal as an exploded view: a pinned screen tilts into 3D and its panels lift apart on
 * the scroll, each lighting up in turn beside its description, then it settles back together.
 * Narrow screens and reduced motion get the regular feature grid.
 */
export function ExplodedTerminal() {
  const reduce = useReducedMotion();
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 960px)");
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  if (reduce || !wide) return <Bento />;
  return <Exploded />;
}

function Exploded() {
  const container = useRef<HTMLElement>(null);
  const { scrollYProgress: p } = useScroll({ target: container, offset: ["start start", "end end"] });
  const rotateX = useTransform(p, [0, 0.18, 0.82, 1], [8, 54, 54, 8]);
  const rotateZ = useTransform(p, [0, 0.18, 0.82, 1], [0, -26, -26, 0]);
  const scale = useTransform(p, [0, 0.18, 0.82, 1], [0.94, 0.9, 0.9, 0.94]);
  const explode = useTransform(p, [0.1, 0.26, 0.8, 0.95], [0, 1, 1, 0]);
  const [active, setActive] = useState(-1);
  useMotionValueEvent(p, "change", (value) => {
    setActive(value < 0.24 || value > 0.86 ? -1 : Math.min(PANELS.length - 1, Math.floor(((value - 0.24) / 0.6) * PANELS.length)));
  });

  return (
    <section ref={container} className="s-exploded" id="features" aria-labelledby="exploded-title">
      <div className="s-exploded-sticky">
        <div className="s-container s-exploded-grid">
          <div className="s-exploded-copy">
            <Reveal>
              <p className="s-kicker">The terminal</p>
              <h2 id="exploded-title" className="s-h2">Everything a tape reader needs. <span className="s-dim">Nothing that guesses.</span></h2>
            </Reveal>
            <ol className="s-exploded-list">
              {PANELS.map((panel, index) => (
                <li key={panel.key} className={index === active ? "on" : active > index ? "done" : undefined}>
                  <span className="s-exploded-num">{String(index + 1).padStart(2, "0")}</span>
                  <div>
                    <h3>{panel.title}</h3>
                    <p>{panel.text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
          <div className="s-exploded-stage" aria-hidden="true">
            <motion.div className="s-exploded-screen" style={{ rotateX, rotateZ, scale }}>
              <div className="s-exploded-bar">
                <span className="s-term-dots"><i /><i /><i /></span>
                <b>BTCUSDT · Perp</b>
                <span>1m</span>
                <span>Footprint</span>
                <span className="s-term-live"><i /> Data feed · live</span>
              </div>
              {PANELS.map((panel, index) => (
                <Panel key={panel.key} area={panel.area} lift={panel.lift} explode={explode} active={index === active} title={panel.title}>
                  {panel.mini}
                </Panel>
              ))}
              <motion.div className="s-exploded-shadow" style={{ opacity: explode }} />
            </motion.div>
          </div>
        </div>
      </div>
    </section>
  );
}

function Panel({ area, lift, explode, active, title, children }: { area: string; lift: number; explode: MotionValue<number>; active: boolean; title: string; children: ReactNode }) {
  const raise = useSpring(0, { stiffness: 220, damping: 22 });
  useEffect(() => raise.set(active ? 120 : 0), [active, raise]);
  const z = useTransform([explode, raise], ([value, extra]: number[]) => value * lift * 1.6 + extra);
  return (
    <motion.div className={`s-exploded-panel${active ? " on" : ""}`} style={{ gridArea: area, z }}>
      <span className="s-exploded-tag">{title}</span>
      <div className="s-exploded-body">{children}</div>
    </motion.div>
  );
}
