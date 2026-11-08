"use client";

import { motion, useMotionValueEvent, useReducedMotion, useScroll, useTransform, type MotionValue } from "motion/react";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MiniFootprint, MiniHeat, MiniSignals } from "../bento";
import { ActionLink } from "../action-link";
import { isLite } from "../lite";
import { Scramble, useOnScreen } from "../motion";
import { useSignedIn } from "../session";
import type { FilmBus } from "./film-bus";
import { CHAPTERS, panelKeyframes } from "./film-math";
import { createGame, formatUsd, priceAt, type GameState, type Wall } from "./market-game";
import { onSoundChange, setSound } from "./tape-audio";

const FilmScene = dynamic(() => import("./film-scene"), { ssr: false });

const STYLE_NAMES = ["Heat", "Thermal", "Bid / Ask", "Walls"];
const MORE_STYLES = ["Levels", "Wall lines", "Depth bands"];

function webglAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/**
 * The homepage film: one sticky WebGL stage scrubbed by the scroll. It opens on a candle you can
 * push around with the pointer ("be the market") and then dives into it. From there it travels
 * through the footprint, the order book, a sweep and an absorption and the seven map styles
 * before landing in the terminal. Reduced motion or no WebGL gets the same story as plain sections.
 */
export function Film() {
  const reduce = useReducedMotion();
  const [mode, setMode] = useState<"pending" | "film" | "static">("pending");
  useEffect(() => setMode(reduce || isLite() || !webglAvailable() ? "static" : "film"), [reduce]);
  // The static story has nothing to compile: let the intro finish straight away.
  useEffect(() => {
    if (mode === "static") window.dispatchEvent(new Event("ofi:film-ready"));
  }, [mode]);
  if (mode === "static") return <FilmStatic />;
  return <FilmStage sceneEnabled={mode === "film"} />;
}

function FilmStage({ sceneEnabled }: { sceneEnabled: boolean }) {
  const signedIn = useSignedIn();
  const container = useRef<HTMLElement>(null);
  const [onScreenRef, onScreen] = useOnScreen<HTMLDivElement>("0px");
  const { scrollYProgress } = useScroll({ target: container, offset: ["start start", "end end"] });
  const [chapter, setChapter] = useState(0);
  const [mapStyle, setMapStyle] = useState(0);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const [score, setScore] = useState({ broken: 0, swept: 0 });
  const [sound, setSoundState] = useState(false);
  const [shared, setShared] = useState<"idle" | "copied">("idle");
  const [loaded, setLoaded] = useState(false);
  const [coarse, setCoarse] = useState(false);

  const els = useRef<FilmBus["els"]>({ price: null, delta: null, swept: null, walls: null, mode: null, priceTag: null, wallTags: [], callouts: {} });
  const bus = useMemo<FilmBus>(
    () => ({
      progress: () => scrollYProgress.get(),
      pointer: { x: 0, y: 0, at: 0, inside: false },
      played: false,
      touch: false,
      game: createGame(),
      els: els.current,
      onBreak: () => undefined,
      onReady: () => undefined,
    }),
    [scrollYProgress],
  );
  bus.onBreak = (wall: Wall, game: GameState) => {
    if (!bus.played) return; // the attract loop does not score
    setToast({ id: game.time, text: `${wall.side === "ask" ? "Sell" : "Buy"} wall swept · ${wall.size} BTC · ${formatUsd(wall.size * priceAt(wall.y))}` });
    setScore({ broken: game.broken, swept: game.sweptUsd });
  };
  bus.onReady = () => {
    setLoaded(true);
    window.dispatchEvent(new Event("ofi:film-ready"));
  };

  useEffect(() => onSoundChange(setSoundState), []);
  useEffect(() => {
    const touch = window.matchMedia("(pointer: coarse)").matches;
    bus.touch = touch;
    setCoarse(touch);
  }, [bus]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 1800);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => () => void setSound(false), []);

  useMotionValueEvent(scrollYProgress, "change", (p) => {
    let index = 0;
    CHAPTERS.forEach((item, position) => {
      if (p >= item.from - 0.04) index = position;
    });
    setChapter(index);
    setMapStyle(Math.min(3, Math.max(0, Math.round(((p - 0.75) / 0.13) * 3))));
  });

  const movePointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    bus.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    bus.pointer.y = -(((event.clientY - rect.top) / rect.height) * 2 - 1);
    bus.pointer.at = performance.now();
    bus.pointer.inside = true;
    if (!bus.played && scrollYProgress.get() < 0.07) {
      // The visitor takes over from the attract loop: their score starts at zero.
      bus.played = true;
      Object.assign(bus.game, { delta: 0, volume: 0, sweptUsd: 0, broken: 0 });
    }
  };

  const share = async () => {
    const text = `I just swept ${formatUsd(score.swept)} of BTC liquidity with my cursor on Undercandle.`;
    const url = window.location.origin;
    try {
      if (navigator.share) await navigator.share({ title: "Undercandle", text, url });
      else {
        await navigator.clipboard.writeText(`${text} ${url}`);
        setShared("copied");
        window.setTimeout(() => setShared("idle"), 1800);
      }
    } catch {
      // Cancelled by the visitor.
    }
  };

  const jump = (index: number) => {
    const element = container.current;
    if (!element) return;
    const item = CHAPTERS[index];
    const at = index === 0 ? 0 : (item.from + item.to) / 2;
    const top = element.getBoundingClientRect().top + window.scrollY + at * (element.offsetHeight - window.innerHeight);
    window.scrollTo({ top, behavior: "smooth" });
  };

  const launch = signedIn ? { href: "/terminal", label: "Open the terminal" } : { href: "/login?return_to=/terminal", label: "Start the free beta" };

  return (
    <section ref={container} className="s-film" aria-label="How order flow works">
      <span id="how-it-works" className="s-film-anchor" aria-hidden="true" />
      <div
        ref={onScreenRef}
        className={`s-film-stage${loaded ? " loaded" : ""}`}
        onPointerMove={movePointer}
        onPointerDown={movePointer}
        onPointerLeave={(event) => {
          // A finger lifting also "leaves": taps keep their target until the idle timeout.
          if (event.pointerType === "mouse") bus.pointer.inside = false;
        }}
      >
        <div className="s-film-bg" aria-hidden="true" />
        {sceneEnabled && <FilmScene bus={bus} active={onScreen} />}
        <div className="s-film-vignette" aria-hidden="true" />

        {/* labels pinned to the 3D scene (positioned by the scene every frame) */}
        <div className="s-film-pins" aria-hidden="true">
          {bus.game.walls.map((wall, index) => (
            <span key={wall.id} ref={(node) => void (els.current.wallTags[index] = node)} className={`s-pin s-pin-wall ${wall.side}`} />
          ))}
          <span ref={(node) => void (els.current.priceTag = node)} className="s-pin s-pin-price">
            <span ref={(node) => void (els.current.price = node)}>75,800.0</span>
          </span>
          <span ref={(node) => void (els.current.callouts.poc = node)} className="s-pin s-callout gold"><b>POC</b> busiest price</span>
          <span ref={(node) => void (els.current.callouts.imbalance = node)} className="s-pin s-callout buy"><b>3 : 1</b> buy imbalance</span>
          <span ref={(node) => void (els.current.callouts.sweep = node)} className="s-pin s-callout up gold"><b>Swept</b> 412 BTC wall taken</span>
          <span ref={(node) => void (els.current.callouts.hold = node)} className="s-pin s-callout up buy"><b>Absorbed</b> 256 BTC · wall held</span>
        </div>

        {/* chapter 0: the hero and the game */}
        <Panel progress={scrollYProgress} range={[0, 0, 0.065, 0.1]} className="s-film-hero" active={chapter === 0}>
          <p className="s-eyebrow s-eyebrow-live">
            <span className="s-live-dot" aria-hidden="true" />
            Interactive · you are the price
          </p>
          <h1 className="s-film-title">
            <span className="s-line">Every candle</span>
            <span className="s-line">is hiding</span>
            <span className="s-line accent">a fight.</span>
          </h1>
          <p className="s-film-sub">
            Undercandle is an order-flow terminal for Bitcoin futures. It shows who is fighting: every trade, 1,000 levels of
            resting orders and the moment one side gives up. {coarse ? "Tap above or below the candle" : "Move your cursor up and down"} to push price into the walls.
          </p>
          <div className="s-hero-ctas">
            <ActionLink href={launch.href} label={launch.label} size="lg" magnetic />
            <button type="button" className="s-btn s-btn-glass s-btn-lg" onClick={() => jump(1)}>
              Play the story
              <span className="s-scroll-arrow" aria-hidden="true">↓</span>
            </button>
          </div>
        </Panel>

        <Panel progress={scrollYProgress} range={[0, 0, 0.065, 0.1]} className="s-film-hud s-glass" active={chapter === 0} label="Your candle">
          <div className="s-hud-head">
            <span>
              BTCUSDT · Perp
              <em ref={(node) => void (els.current.mode = node)} className="s-hud-mode">Auto-play</em>
            </span>
            <button type="button" className={`s-sound${sound ? " on" : ""}`} aria-pressed={sound} onClick={() => setSound(!sound)}>
              <SpeakerIcon on={sound} />
              {sound ? "Sound on" : "Sound off"}
            </button>
          </div>
          <dl className="s-hud-grid">
            <div><dt>Delta</dt><dd ref={(node) => void (els.current.delta = node)} className="s-num">+0.0 BTC</dd></div>
            <div><dt>Liquidity swept</dt><dd ref={(node) => void (els.current.swept = node)} className="s-num">$0</dd></div>
            <div><dt>Walls broken</dt><dd ref={(node) => void (els.current.walls = node)} className="s-num">0</dd></div>
          </dl>
          {score.broken > 0 ? (
            <button type="button" className="s-hud-share" onClick={share}>
              {shared === "copied" ? "Copied. Paste it anywhere." : `Share your sweep · ${formatUsd(score.swept)}`}
            </button>
          ) : (
            <p className="s-hud-hint">{coarse ? "Tap above the candle to buy, below to sell." : "Push into a wall and hold. That is aggressive orders eating resting size."}</p>
          )}
        </Panel>

        <div className="s-film-toast-slot" aria-live="polite">
          {toast && (
            <motion.p key={toast.id} className="s-film-toast" initial={{ opacity: 0, y: 12, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }}>
              {toast.text}
            </motion.p>
          )}
        </div>

        {/* chapters 1–4 */}
        <Chapter progress={scrollYProgress} index={1} active={chapter === 1} kicker="Footprint" title="Open the candle.">
          A candle is thousands of trades squashed into four prices. The footprint splits it back out by price: sellers hitting bids on
          the left of each cell, buyers lifting asks on the right, the busiest level in gold, 3 : 1 imbalances lit up.
        </Chapter>
        <Chapter progress={scrollYProgress} index={2} active={chapter === 2} kicker="Liquidity map" title="See who is waiting.">
          Under the price sits the order book: 1,000 levels a side, recorded every 2 seconds. Each tower is resting size at one price
          and moment. The tall ridges are walls: size waiting for price to come to it.
        </Chapter>
        <Chapter progress={scrollYProgress} index={3} active={chapter === 3} kicker="Signals" title="Swept or held.">
          When price eats through a wall, that&apos;s a sweep. When a wall soaks up aggressive orders and price turns away, that&apos;s
          absorption. The terminal flags both as they happen, along with the rule that fired.
        </Chapter>
        <Chapter progress={scrollYProgress} index={4} active={chapter === 4} kicker="Seven styles" title="One book. Your lens.">
          The same order book, drawn the way you read best. Pick a classic heatmap or clean lines on the walls that matter.
          <span className="s-style-chips">
            {STYLE_NAMES.map((name, index) => (
              <span key={name} className={index === mapStyle ? "on" : undefined}>{name}</span>
            ))}
            {MORE_STYLES.map((name) => (
              <span key={name} className="more">{name}</span>
            ))}
          </span>
        </Chapter>

        {/* chapter 5: dock into the terminal */}
        <TerminalFrame progress={scrollYProgress} />
        <Panel progress={scrollYProgress} range={[0.9, 0.95, 1, 2]} className="s-film-final" active={chapter === 5}>
          <div className="s-final-card s-glass">
            <p className="s-kicker">05 · The terminal</p>
            <h2 className="s-film-h2"><Scramble text="Now read it live." play={chapter === 5} /></h2>
            <p className="s-film-copy">Footprint, liquidity map, signals, replay and research on every BTC perpetual trade. Free during the beta.</p>
            <div className="s-hero-ctas">
              <ActionLink href={launch.href} label={launch.label} size="lg" magnetic />
              <ActionLink href="/features" label="Every feature" variant="glass" size="lg" />
            </div>
          </div>
        </Panel>

        <nav className={`s-film-rail${chapter === 5 ? " docked" : ""}`} aria-label="Story chapters">
          {CHAPTERS.map((item, index) => (
            <button key={item.id} type="button" className={index === chapter ? "on" : undefined} aria-current={index === chapter ? "step" : undefined} onClick={() => jump(index)}>
              <span className="s-rail-num">{String(index).padStart(2, "0")}</span>
              <span className="s-rail-label">{item.label}</span>
            </button>
          ))}
        </nav>
        <p className="s-film-note">Illustrative data</p>
      </div>
    </section>
  );
}

/** A DOM layer that fades in and out over a slice of the scroll. */
function Panel({ progress, range, className, active, label, children }: { progress: MotionValue<number>; range: [number, number, number, number]; className: string; active: boolean; label?: string; children: ReactNode }) {
  const frames = panelKeyframes(range);
  const opacity = useTransform(progress, frames.input, frames.opacity);
  const y = useTransform(progress, frames.input, frames.y);
  return (
    <motion.div className={`s-film-panel ${className}`} style={{ opacity, y, pointerEvents: active ? "auto" : "none" }} aria-hidden={!active} aria-label={label} role={label ? "group" : undefined}>
      {children}
    </motion.div>
  );
}

function Chapter({ progress, index, active, kicker, title, children }: { progress: MotionValue<number>; index: number; active: boolean; kicker: string; title: string; children: ReactNode }) {
  const item = CHAPTERS[index];
  return (
    <Panel progress={progress} range={[item.from - 0.02, item.from + 0.015, item.to - 0.02, item.to + 0.01]} className="s-film-chapter" active={active}>
      <p className="s-kicker">{String(index).padStart(2, "0")} · {kicker}</p>
      <h2 className="s-film-h2"><Scramble text={title} play={active} /></h2>
      <p className="s-film-copy">{children}</p>
    </Panel>
  );
}

/** The terminal window the scene docks into at the end. */
function TerminalFrame({ progress }: { progress: MotionValue<number> }) {
  const opacity = useTransform(progress, [0.89, 0.95], [0, 1]);
  const scale = useTransform(progress, [0.89, 0.97], [1.25, 1]);
  return (
    <motion.div className="s-film-terminal" style={{ opacity, scale }} aria-hidden="true">
      <div className="s-term-bar">
        <span className="s-term-dots"><i /><i /><i /></span>
        <span className="s-term-sym">BTCUSDT · Perp</span>
        <span className="s-term-tabs"><b>Liquidity map</b><span>Footprint</span></span>
        <span className="s-term-chip">1m</span>
        <span className="s-term-chip">Walls</span>
        <span className="s-term-live"><i /> Data feed · live</span>
      </div>
      <div className="s-term-axis">
        {["76,200", "76,000", "75,800", "75,600", "75,400"].map((price) => (
          <span key={price}>{price}</span>
        ))}
      </div>
    </motion.div>
  );
}

function SpeakerIcon({ on }: { on: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M2 6h2.5L8 3v10L4.5 10H2z" fill="currentColor" />
      {on ? (
        <path d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.3 6.3 0 0 1 0 9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      ) : (
        <path d="M10.5 6l4 4M14.5 6l-4 4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      )}
    </svg>
  );
}

/** The same story without WebGL or motion: plain sections with the static previews. */
function FilmStatic() {
  const signedIn = useSignedIn();
  const launch = signedIn ? { href: "/terminal", label: "Open the terminal" } : { href: "/login?return_to=/terminal", label: "Start the free beta" };
  const rows: { kicker: string; title: string; text: string; visual: ReactNode }[] = [
    { kicker: "01 · Footprint", title: "Open the candle.", text: "The footprint splits every candle by price: sellers hitting bids, buyers lifting asks, the busiest level in gold and 3 : 1 imbalances marked.", visual: <MiniFootprint /> },
    { kicker: "02 · Liquidity map", title: "See who is waiting.", text: "1,000 levels of resting orders a side, recorded every 2 seconds and drawn as a heatmap. Walls are where size waits for price.", visual: <MiniHeat /> },
    { kicker: "03 · Signals", title: "Swept or held.", text: "Sweeps, absorption, exhaustion, trapped traders and delta divergence. Each is flagged as it happens, with the rule that fired.", visual: <MiniSignals /> },
  ];
  return (
    <section className="s-film-static" aria-labelledby="film-static-title">
      <div className="s-container s-film-static-hero">
        <p className="s-eyebrow">Order flow for BTC perpetuals</p>
        <h1 id="film-static-title" className="s-film-title">
          <span className="s-line">Every candle</span>
          <span className="s-line">is hiding</span>
          <span className="s-line accent">a fight.</span>
        </h1>
        <p className="s-film-sub">Undercandle is an order-flow terminal for Bitcoin futures. It shows who is fighting: every trade, 1,000 levels of resting orders and the moment one side gives up.</p>
        <div className="s-hero-ctas">
          <ActionLink href={launch.href} label={launch.label} size="lg" />
          <ActionLink href="/features" label="Every feature" variant="glass" size="lg" />
        </div>
      </div>
      <div className="s-container s-film-static-rows">
        {rows.map((row) => (
          <article key={row.kicker} className="s-film-static-row s-glass">
            <div>
              <p className="s-kicker">{row.kicker}</p>
              <h2 className="s-film-h2">{row.title}</h2>
              <p className="s-film-copy">{row.text}</p>
            </div>
            <div className="s-film-static-visual" aria-hidden="true">{row.visual}</div>
          </article>
        ))}
      </div>
    </section>
  );
}
