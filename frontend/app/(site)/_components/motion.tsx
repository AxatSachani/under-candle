"use client";

import { animate, motion, useInView, useMotionValue, useReducedMotion, useSpring, type HTMLMotionProps } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";

/** Fades, lifts and un-blurs its children the first time they scroll into view. */
export function Reveal({ children, delay = 0, y = 24, className, as = "div" }: { children: ReactNode; delay?: number; y?: number; className?: string; as?: "div" | "li" | "section" }) {
  const reduce = useReducedMotion();
  const Component = motion[as];
  return (
    <Component
      className={className}
      initial={reduce ? false : { opacity: 0, y, filter: "blur(8px)" }}
      // The blur is removed once in view: a lingering filter breaks gradient (clipped) text.
      whileInView={{ opacity: 1, y: 0, filter: "blur(0px)", transitionEnd: { filter: "none" } }}
      viewport={{ once: true, margin: "-60px" }}
      transition={{ duration: 0.8, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </Component>
  );
}

/**
 * A card that tilts toward the pointer with a moving glare. The tilt is clamped to a few
 * degrees; touch and reduced-motion users get a flat card.
 */
export function TiltCard({ children, className = "", max = 7, ...rest }: { children: ReactNode; className?: string; max?: number } & HTMLMotionProps<"div">) {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  const rotateX = useSpring(0, { stiffness: 180, damping: 18 });
  const rotateY = useSpring(0, { stiffness: 180, damping: 18 });
  const onMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (reduce || event.pointerType !== "mouse" || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    rotateY.set((x - 0.5) * max * 2);
    rotateX.set((0.5 - y) * max * 2);
    ref.current.style.setProperty("--gx", `${x * 100}%`);
    ref.current.style.setProperty("--gy", `${y * 100}%`);
  };
  const onLeave = () => {
    rotateX.set(0);
    rotateY.set(0);
  };
  return (
    <motion.div ref={ref} className={`s-tilt ${className}`} style={{ rotateX, rotateY, transformPerspective: 900 }} onPointerMove={onMove} onPointerLeave={onLeave} {...rest}>
      {children}
      <span className="s-glare" aria-hidden="true" />
    </motion.div>
  );
}

/** Counts up to `value` when scrolled into view (instant under reduced motion). */
export function CountUp({ value, decimals = 0, prefix = "", suffix = "" }: { value: number; decimals?: number; prefix?: string; suffix?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true, margin: "-40px" });
  const reduce = useReducedMotion();
  const count = useMotionValue(reduce ? value : 0);
  const [text, setText] = useState(() => format(reduce ? value : 0, decimals));
  useEffect(() => count.on("change", (latest) => setText(format(latest, decimals))), [count, decimals]);
  useEffect(() => {
    if (!inView || reduce) return;
    const controls = animate(count, value, { duration: 1.6, ease: [0.16, 1, 0.3, 1] });
    return () => controls.stop();
  }, [inView, reduce, count, value]);
  return (
    <span ref={ref} className="s-num">
      {prefix}
      {text}
      {suffix}
    </span>
  );
}

const format = (value: number, decimals: number) => value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

/** True while the element is on screen: heavy animations pause when it is not. */
export function useOnScreen<T extends Element>(margin = "120px") {
  const ref = useRef<T>(null);
  const visible = useInView(ref, { margin: margin as `${number}px` });
  return [ref, visible] as const;
}

const GLYPHS = "0123456789×+−.$%";

/**
 * Text that decodes itself like a ticker each time `play` turns true: characters cycle through
 * digits and settle left to right. Screen readers get the real text; reduced motion skips it.
 */
export function Scramble({ text, play }: { text: string; play: boolean }) {
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(text);
  useEffect(() => {
    if (!play || reduce) {
      setShown(text);
      return;
    }
    let frame = 0;
    let raf = 0;
    const total = 26;
    const step = () => {
      frame += 1;
      const settled = Math.floor((frame / total) * text.length);
      setShown(
        Array.from(text, (char, index) => (index < settled || char === " " ? char : GLYPHS[Math.floor(Math.random() * GLYPHS.length)])).join(""),
      );
      if (frame < total) raf = requestAnimationFrame(step);
      else setShown(text);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [play, reduce, text]);
  return (
    <>
      <span className="s-sr">{text}</span>
      <span aria-hidden="true">{shown}</span>
    </>
  );
}
