"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";

type Feature = { title: string; text: string; points: string[]; visual: ReactNode };

/**
 * Feature tour: the descriptions scroll on the left while one sticky screen on the right flips
 * to the feature you are reading. On narrow screens each visual sits under its text instead.
 */
export function Showcase({ features }: { features: Feature[] }) {
  const reduce = useReducedMotion();
  const [active, setActive] = useState(0);
  const items = useRef<(HTMLElement | null)[]>([]);

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) setActive(Number((entry.target as HTMLElement).dataset.index));
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    items.current.forEach((item) => item && observer.observe(item));
    return () => observer.disconnect();
  }, []);

  return (
    <section className="s-section tight" aria-label="Features">
      <div className="s-container s-show">
        <div className="s-show-list">
          {features.map((feature, index) => (
            <article key={feature.title} id={feature.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")} ref={(node) => void (items.current[index] = node)} data-index={index} className={`s-show-item${index === active ? " on" : ""}`}>
              <span className="s-show-num">{String(index + 1).padStart(2, "0")} / {String(features.length).padStart(2, "0")}</span>
              <h2>{feature.title}</h2>
              <p>{feature.text}</p>
              <ul className="s-feature-list">
                {feature.points.map((point) => (
                  <li key={point}>
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" className="s-check"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    {point}
                  </li>
                ))}
              </ul>
              <div className="s-show-inline s-glass" aria-hidden="true">{feature.visual}</div>
            </article>
          ))}
        </div>
        <div className="s-show-stage" aria-hidden="true">
          <div className="s-show-screen s-glass">
            <div className="s-show-bar">
              <span className="s-term-dots"><i /><i /><i /></span>
              <b>{features[active].title}</b>
              <span className="s-show-dots">
                {features.map((feature, index) => <i key={feature.title} className={index === active ? "on" : undefined} />)}
              </span>
            </div>
            <div className="s-show-view">
              {/* Both visuals are absolutely positioned, so the old one exits while the new one enters. */}
              <AnimatePresence initial={false}>
                <motion.div
                  key={active}
                  className="s-show-visual"
                  initial={reduce ? { opacity: 0 } : { opacity: 0, rotateY: -28, z: -120, filter: "blur(6px)" }}
                  animate={{ opacity: 1, rotateY: 0, z: 0, filter: "blur(0px)", transitionEnd: { filter: "none" } }}
                  exit={reduce ? { opacity: 0 } : { opacity: 0, rotateY: 22, z: -120, filter: "blur(6px)" }}
                  transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
                >
                  {features[active].visual}
                </motion.div>
              </AnimatePresence>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
