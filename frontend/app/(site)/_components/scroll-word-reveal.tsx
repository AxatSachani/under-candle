"use client";

import { motion, useReducedMotion, useScroll, useTransform, type MotionValue } from "motion/react";
import { Fragment, useRef } from "react";

/*
 * A statement pinned on screen while its words light up with the scroll, with a progress line
 * beside it. Adapted from Motion's free "Scroll word reveal" example
 * (motion.dev/examples/react-text-scroll-word-reveal): same word timing, restyled for Undercandle,
 * with accent words for the phrases that carry the point.
 */

const START_OPACITY = 0.15;
const SPREAD = 0.8; // words start lighting up across the first 80% of the scroll
const WORD_DURATION = 0.2; // each word takes 20% of the scroll to reach full opacity

export function wordRange(index: number, count: number) {
  const start = count <= 1 ? 0 : (index / (count - 1)) * SPREAD;
  return { start, end: Math.min(1, start + WORD_DURATION) };
}

export function wordOpacity(progress: number, { start, end }: { start: number; end: number }) {
  if (progress <= start) return START_OPACITY;
  if (progress >= end) return 1;
  return START_OPACITY + (1 - START_OPACITY) * ((progress - start) / (end - start));
}

function Word({ progress, index, count, still, accent, children }: { progress: MotionValue<number>; index: number; count: number; still: boolean; accent: boolean; children: string }) {
  const range = wordRange(index, count);
  const opacity = useTransform(progress, (latest) => wordOpacity(latest, range));
  return (
    <motion.span aria-hidden="true" className={accent ? "accent" : undefined} style={still ? undefined : { opacity }}>
      {children}
    </motion.span>
  );
}

export function ScrollWordReveal({ id, kicker, text, accents = [] }: { id: string; kicker: string; text: string; accents?: string[] }) {
  const section = useRef<HTMLElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({ target: section, offset: ["start start", "end end"] });
  const words = text.split(" ");
  const accent = new Set(accents.map((word) => word.toLowerCase()));
  return (
    <section ref={section} className="s-reveal" aria-labelledby={id}>
      <div className="s-reveal-stage">
        <div className="s-container s-reveal-layout">
          <div className="s-reveal-progress" aria-hidden="true">
            <motion.span style={{ scaleY: reduce ? 1 : scrollYProgress }} />
          </div>
          <div>
            <p className="s-kicker">{kicker}</p>
            <h2 id={id} className="s-reveal-text" aria-label={text}>
              {words.map((word, index) => (
                <Fragment key={`${word}-${index}`}>
                  <Word progress={scrollYProgress} index={index} count={words.length} still={Boolean(reduce)} accent={accent.has(word.replace(/[.,:;]/g, "").toLowerCase())}>
                    {word}
                  </Word>
                  {index < words.length - 1 ? " " : null}
                </Fragment>
              ))}
            </h2>
          </div>
        </div>
      </div>
    </section>
  );
}
