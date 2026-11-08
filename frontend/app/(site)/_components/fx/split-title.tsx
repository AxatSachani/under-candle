"use client";

import { motion, useReducedMotion } from "motion/react";
import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";

const FROM = [123, 231, 255]; // the .s-grad stops: cyan → gold
const TO = [245, 197, 66];

const textOf = (node: ReactNode): string =>
  Children.toArray(node)
    .map((child) => (typeof child === "string" ? child : isValidElement(child) ? textOf((child as ReactElement<{ children?: ReactNode }>).props.children) : ""))
    .join("");

/**
 * A headline whose words rise into place one after another. Works on mixed content (plain text
 * plus styled spans): strings are split into words, elements keep their styling. Gradient
 * (`s-grad`) spans are coloured word by word instead, since Chrome drops clipped gradient text on
 * animated layers.
 */
export function SplitTitle({ children, as: Tag = "h1", className, delay = 0.1 }: { children: ReactNode; as?: "h1" | "h2"; className?: string; delay?: number }) {
  const reduce = useReducedMotion();
  let index = 0;
  const split = (node: ReactNode, gradient?: { count: number; seen: number }): ReactNode =>
    Children.map(node, (child) => {
      if (typeof child === "string") {
        return child.split(/(\s+)/).map((part, position) => {
          if (!part.trim()) return part;
          const order = index;
          index += 1;
          let color: string | undefined;
          if (gradient) {
            const t = gradient.count > 1 ? gradient.seen / (gradient.count - 1) : 0;
            gradient.seen += 1;
            color = `rgb(${FROM.map((channel, c) => Math.round(channel + (TO[c] - channel) * t)).join(",")})`;
          }
          return (
            <span key={position} className="s-split-word">
              <motion.span
                className="s-split-inner"
                style={color ? { color } : undefined}
                initial={reduce ? false : { y: "105%", rotate: 4 }}
                animate={{ y: "0%", rotate: 0 }}
                transition={{ duration: 0.8, delay: delay + order * 0.06, ease: [0.22, 1, 0.36, 1] }}
              >
                {part}
              </motion.span>
            </span>
          );
        });
      }
      if (isValidElement(child)) {
        const element = child as ReactElement<{ children?: ReactNode; className?: string }>;
        const isGradient = element.props.className?.split(" ").includes("s-grad");
        const words = isGradient ? { count: textOf(element.props.children).trim().split(/\s+/).length, seen: 0 } : gradient;
        const className = isGradient ? element.props.className!.replace("s-grad", "s-grad-split") : element.props.className;
        return cloneElement(element, { className }, split(element.props.children, words));
      }
      return child;
    });
  return <Tag className={className}>{split(children)}</Tag>;
}
