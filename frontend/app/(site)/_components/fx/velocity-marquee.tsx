"use client";

import { motion, useAnimationFrame, useMotionValue, useReducedMotion, useScroll, useSpring, useTransform, useVelocity } from "motion/react";
import { useRef, type ReactNode } from "react";

/**
 * A marquee driven by the scroll. It drifts on its own and speeds up with the scroll velocity.
 * Scrolling back up flips its direction. It leans (skews) while it moves fast: the tape
 * reacting to activity. Hover pauses it. Reduced motion: a static, scrollable row.
 */
export function VelocityMarquee({ children, baseSpeed = 30, reverse = false, className = "" }: { children: ReactNode; baseSpeed?: number; reverse?: boolean; className?: string }) {
  const reduce = useReducedMotion();
  const x = useMotionValue(0);
  const track = useRef<HTMLDivElement>(null);
  const paused = useRef(false);
  const direction = useRef(reverse ? -1 : 1);
  const { scrollY } = useScroll();
  const velocity = useSpring(useVelocity(scrollY), { damping: 50, stiffness: 400 });
  const boost = useTransform(velocity, [-2500, 0, 2500], [-6, 0, 6], { clamp: false });
  const skew = useTransform(velocity, [-2500, 0, 2500], [6, 0, -6]);

  useAnimationFrame((_, delta) => {
    if (reduce || paused.current || !track.current) return;
    const half = track.current.scrollWidth / 2;
    if (!half) return;
    const extra = boost.get();
    if (extra < -0.4) direction.current = reverse ? 1 : -1;
    else if (extra > 0.4) direction.current = reverse ? -1 : 1;
    const step = direction.current * baseSpeed * (1 + Math.abs(extra)) * (delta / 1000);
    let next = x.get() - step;
    if (next <= -half) next += half;
    if (next > 0) next -= half;
    x.set(next);
  });

  return (
    <div className={`s-vmarquee ${className}`} onPointerEnter={() => (paused.current = true)} onPointerLeave={() => (paused.current = false)}>
      <motion.div ref={track} className="s-vmarquee-track" style={reduce ? undefined : { x, skewX: skew }}>
        <div className="s-vmarquee-group">{children}</div>
        <div className="s-vmarquee-group" aria-hidden="true">{children}</div>
      </motion.div>
    </div>
  );
}
