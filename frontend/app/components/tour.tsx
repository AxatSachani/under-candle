"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

export type TourStep = { target: string; title: string; body: string };

/** Set once the tour has been finished or skipped on this browser. */
export const TOUR_KEY = "orderflow.terminal.tour.v1";

export function tourSeen(): boolean {
  try {
    return window.localStorage.getItem(TOUR_KEY) !== null;
  } catch {
    // Storage blocked: do not show the tour on every visit.
    return true;
  }
}

const CARD_WIDTH = 320;
const GAP = 12;
const PAD = 6;

type Box = { top: number; left: number; width: number; height: number };

/**
 * A short guided tour: each step dims the page except one element and explains it beside it.
 * Esc or "Skip" ends it; either way it is not shown again on this browser.
 */
export function Tour({ steps, onClose }: { steps: TourStep[]; onClose: () => void }) {
  const [index, setIndex] = useState(0);
  const [target, setTarget] = useState<Box | null>(null);
  const [card, setCard] = useState<{ top: number; left: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const step = steps[index];
  const last = index === steps.length - 1;

  const finish = () => {
    try {
      window.localStorage.setItem(TOUR_KEY, new Date().toISOString());
    } catch {
      // Nothing to remember it in; it can still be closed.
    }
    onClose();
  };

  // Follow the highlighted element through resizes and layout changes.
  useEffect(() => {
    const element = document.querySelector<HTMLElement>(step.target);
    const measure = () => {
      const rect = element?.getBoundingClientRect();
      setTarget(rect && rect.width > 0 ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height } : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (element) observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [step.target]);

  // Below the element if it fits, else above, else inside its top (the chart fills the screen);
  // centred on the element and kept on screen. A missing element centres the card.
  useLayoutEffect(() => {
    const height = cardRef.current?.offsetHeight ?? 180;
    const width = Math.min(CARD_WIDTH, window.innerWidth - 2 * GAP);
    const clampLeft = (left: number) => Math.max(GAP, Math.min(left, window.innerWidth - width - GAP));
    if (!target) {
      setCard({ top: Math.max(GAP, (window.innerHeight - height) / 2), left: clampLeft((window.innerWidth - width) / 2) });
      return;
    }
    const left = clampLeft(target.left + target.width / 2 - width / 2);
    const below = target.top + target.height + PAD + GAP;
    const above = target.top - PAD - GAP - height;
    if (below + height <= window.innerHeight - GAP) setCard({ top: below, left });
    else if (above >= GAP) setCard({ top: above, left });
    else setCard({ top: Math.max(GAP, target.top + 48), left });
  }, [target, index]);

  // Focus Next once the card is placed (a hidden card cannot take focus).
  const placed = card !== null;
  useEffect(() => {
    if (placed) nextRef.current?.focus();
  }, [index, placed]);

  return (
    <div className="tour" onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        finish();
      } else if (event.key === "ArrowRight" && !last) {
        setIndex(index + 1);
      } else if (event.key === "ArrowLeft" && index > 0) {
        setIndex(index - 1);
      }
    }}>
      {/* Blocks clicks on the page while the tour runs; the dimming is the spotlight's shadow. */}
      <div className={`tour-backdrop${target ? "" : " dim"}`} aria-hidden="true" />
      {target && <div className="tour-spot" aria-hidden="true" style={{ top: target.top - PAD, left: target.left - PAD, width: target.width + 2 * PAD, height: target.height + 2 * PAD }} />}
      <div
        ref={cardRef}
        className="tour-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={card ? { top: card.top, left: card.left } : { visibility: "hidden" }}
      >
        <small className="tour-count">{index + 1} of {steps.length}</small>
        <h2 id={titleId}>{step.title}</h2>
        <p>{step.body}</p>
        <div className="tour-dots" aria-hidden="true">
          {steps.map((item, dot) => <i key={item.title} className={dot === index ? "on" : ""} />)}
        </div>
        <footer>
          <button type="button" className="tour-skip" onClick={finish}>{last ? "Close" : "Skip tour"}</button>
          <span>
            {index > 0 && <button type="button" className="tool-button" onClick={() => setIndex(index - 1)}>Back</button>}
            <button ref={nextRef} type="button" className="tour-next" onClick={() => (last ? finish() : setIndex(index + 1))}>{last ? "Done" : "Next"}</button>
          </span>
        </footer>
      </div>
    </div>
  );
}
