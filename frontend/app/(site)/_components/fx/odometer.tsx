"use client";

import { motion, useInView, useReducedMotion } from "motion/react";
import { useRef } from "react";

/**
 * A mechanical counter: each digit is a wheel that rolls up to its value (with a few extra
 * turns, rightmost digits spinning longest) when it scrolls into view.
 */
export function Odometer({ value }: { value: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true, margin: "-40px" });
  const reduce = useReducedMotion();
  const chars = Array.from(value);
  const digits = chars.filter((char) => /\d/.test(char)).length;
  let seen = 0;
  return (
    <span ref={ref} className="s-odo">
      <span className="s-sr">{value}</span>
      <span aria-hidden="true" className="s-odo-row">
        {chars.map((char, index) => {
          if (!/\d/.test(char)) return <span key={index} className="s-odo-sep">{char}</span>;
          const digit = Number(char);
          const order = seen;
          seen += 1;
          const turns = 1 + (digits - order); // later digits travel further
          const target = turns * 10 + digit;
          return (
            <span key={index} className="s-odo-wheel">
              <motion.span
                className="s-odo-strip"
                initial={false}
                animate={{ y: `${-(inView || reduce ? target : 0) * (100 / (10 * (turns + 1)))}%` }}
                transition={{ duration: reduce ? 0 : 1.6 + order * 0.15, ease: [0.16, 1, 0.3, 1] }}
              >
                {Array.from({ length: 10 * (turns + 1) }, (_, step) => (
                  <span key={step}>{step % 10}</span>
                ))}
              </motion.span>
            </span>
          );
        })}
      </span>
    </span>
  );
}
