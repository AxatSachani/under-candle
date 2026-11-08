"use client";

import { motion, useReducedMotion, useSpring } from "motion/react";
import { useRef, useState, type PointerEvent } from "react";
import { Arrow } from "./arrow";

/*
 * Primary and secondary actions. The label rolls on hover and keyboard focus: the current copy
 * slides down and out while a second copy slides in from above. Adapted from Motion's free
 * "Rolling text button" example (motion.dev/examples/react-rolling-text-button): same variants,
 * easing and request queue, restyled for the Undercandle design system.
 */

const outgoing = { rest: { transform: "translateY(0%)" }, active: { transform: "translateY(100%)" } };
const incoming = { rest: { transform: "translateY(-100%)" }, active: { transform: "translateY(0%)" } };
const roll = { duration: 0.3, ease: [0.338, 0.015, 0.395, 0.959] as const };

/** Hover/focus state with a queue, so a fast in-and-out never cuts an animation half way. */
function useRolling() {
  const [active, setActive] = useState(false);
  const activeRef = useRef(false);
  const animating = useRef(false);
  const pending = useRef<boolean | null>(null);
  const hovered = useRef(false);
  const focused = useRef(false);

  const apply = (next: boolean) => {
    activeRef.current = next;
    setActive(next);
  };
  const request = (next: boolean) => {
    if (animating.current) {
      pending.current = next;
      return;
    }
    if (next === activeRef.current) return;
    animating.current = true;
    apply(next);
  };
  const complete = () => {
    if (!animating.current) return;
    animating.current = false;
    const next = pending.current;
    pending.current = null;
    if (next !== null && next !== activeRef.current) {
      animating.current = true;
      apply(next);
    }
  };
  const handlers = {
    onHoverStart: () => {
      hovered.current = true;
      request(true);
    },
    onHoverEnd: () => {
      hovered.current = false;
      request(focused.current);
    },
    onFocus: () => {
      focused.current = true;
      request(true);
    },
    onBlur: () => {
      focused.current = false;
      request(hovered.current);
    },
  };
  return { active, handlers, complete };
}

export function ActionLink({
  href,
  label,
  variant = "primary",
  size = "md",
  arrow = variant === "primary",
  magnetic = false,
  className = "",
}: {
  href: string;
  label: string;
  variant?: "primary" | "glass";
  size?: "sm" | "md" | "lg";
  arrow?: boolean;
  magnetic?: boolean;
  className?: string;
}) {
  const reduce = useReducedMotion();
  const { active, handlers, complete } = useRolling();
  const x = useSpring(0, { stiffness: 220, damping: 14 });
  const y = useSpring(0, { stiffness: 220, damping: 14 });
  const state = active && !reduce ? "active" : "rest";

  const pull = (event: PointerEvent<HTMLAnchorElement>) => {
    if (!magnetic || reduce || event.pointerType !== "mouse") return;
    const rect = event.currentTarget.getBoundingClientRect();
    x.set((event.clientX - rect.left - rect.width / 2) * 0.28);
    y.set((event.clientY - rect.top - rect.height / 2) * 0.28);
  };

  return (
    <motion.a
      href={href}
      className={`s-btn s-btn-${variant}${size === "md" ? "" : ` s-btn-${size}`} ${className}`.trim()}
      style={magnetic ? { x, y } : undefined}
      onPointerMove={pull}
      onPointerLeave={() => {
        x.set(0);
        y.set(0);
      }}
      {...handlers}
    >
      <span className="s-roll">
        <span className="s-sr">{label}</span>
        <span className="s-roll-sizer" aria-hidden="true">{label}</span>
        <motion.span className="s-roll-copy" aria-hidden="true" variants={outgoing} initial="rest" animate={state} transition={roll} onAnimationComplete={complete}>
          {label}
        </motion.span>
        <motion.span className="s-roll-copy" aria-hidden="true" variants={incoming} initial="rest" animate={state} transition={roll}>
          {label}
        </motion.span>
      </span>
      {arrow && <Arrow />}
    </motion.a>
  );
}
