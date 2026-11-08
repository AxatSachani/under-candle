"use client";

import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { ActionLink } from "./action-link";
import { GravityField } from "./fx/gravity-field";
import { Odometer } from "./fx/odometer";
import { VelocityMarquee } from "./fx/velocity-marquee";
import { Reveal, TiltCard } from "./motion";
import { FAQS } from "./content";
import { NewsletterForm } from "./newsletter-form";
import { useSignedIn } from "./session";

/** Product facts (from the system itself, not marketing estimates) on rolling counters. */
export function Stats() {
  const items = [
    { value: "1,000", label: "Order-book levels per side, kept in sync from the exchange diff stream" },
    { value: "2s", label: "Between recorded full-depth book snapshots" },
    { value: "7", label: "Liquidity map styles, from heat to swing levels" },
    { value: "300×", label: "Fastest replay speed through stored history" },
  ];
  return (
    <section className="s-section tight s-stats-wrap" aria-label="Platform facts">
      <div className="s-stats-words" aria-hidden="true">
        <VelocityMarquee baseSpeed={40}>
          <span>Every trade</span><span>·</span><span>Exact to 1e-8</span><span>·</span><span>1,000 levels</span><span>·</span><span>No guesses</span><span>·</span>
        </VelocityMarquee>
      </div>
      <div className="s-container s-stats">
        {items.map((item, index) => (
          <Reveal key={item.label} delay={index * 0.08} className="s-stat s-glass">
            <b><Odometer value={item.value} /></b>
            <span>{item.label}</span>
          </Reveal>
        ))}
      </div>
    </section>
  );
}

export const PLANS = [
  {
    name: "Beta",
    price: "Free",
    note: "while in beta",
    highlight: true,
    cta: { label: "Launch the terminal", href: "/login?return_to=/terminal" },
    features: ["Footprint, liquidity map and all seven styles", "All five order-flow signals with evidence", "Replay and research backtests", "Price and signal alerts", "Settings saved to your account"],
  },
  {
    name: "Pro",
    price: "Coming soon",
    note: "planned · join the list for launch pricing",
    highlight: false,
    cta: { label: "Get notified", href: "#newsletter" },
    features: ["Everything in Beta", "More markets and venues", "Longer stored history for research", "Signal sensitivity presets", "Priority support"],
  },
  {
    name: "Desk",
    price: "Talk to us",
    note: "planned · for teams and funds",
    highlight: false,
    cta: { label: "Contact sales", href: "/contact?topic=sales" },
    features: ["Shared workspaces and alerts", "Data export", "Dedicated deployment options", "Onboarding for your desk"],
  },
] as const;

/** The plans: the live one is a holographic card that catches the light; planned ones are frosted. */
export function Pricing({ heading = true }: { heading?: boolean }) {
  return (
    <section className="s-section" id="pricing" aria-labelledby={heading ? "pricing-title" : undefined}>
      <div className="s-container">
        {heading && (
          <Reveal className="s-section-head">
            <p className="s-kicker">Pricing</p>
            <h2 id="pricing-title" className="s-h2">Free while in beta. <span className="s-dim">Honest pricing after.</span></h2>
          </Reveal>
        )}
        <div className="s-plans">
          {PLANS.map((plan, index) => (
            <Reveal key={plan.name} delay={index * 0.08}>
              <TiltCard className={`s-plan s-glass${plan.highlight ? " featured" : " planned"}`} max={plan.highlight ? 10 : 4}>
                {plan.highlight ? <span className="s-holo" aria-hidden="true" /> : <span className="s-plan-lock"><Lock /> Planned</span>}
                {plan.highlight && <span className="s-plan-flag">Available now</span>}
                <h3>{plan.name}</h3>
                <div className="s-plan-price">{plan.price}</div>
                <p className="s-plan-note">{plan.note}</p>
                <ul>
                  {plan.features.map((feature) => (
                    <li key={feature}><Check />{feature}</li>
                  ))}
                </ul>
                <ActionLink href={plan.cta.href} label={plan.cta.label} variant={plan.highlight ? "primary" : "glass"} arrow />
              </TiltCard>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

function Check() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" className="s-check">
      <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Lock() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M4.5 7V5.5a3.5 3.5 0 017 0V7M3.5 7h9v6.5h-9z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}


/**
 * Questions as commands, answers typed into a console: the way the terminal's users already
 * think. Screen readers get the full answer at once; the typing is visual only.
 */
export function Faq({ items = FAQS }: { items?: readonly { q: string; a: string }[] }) {
  const [open, setOpen] = useState(0);
  const [typed, setTyped] = useState(items[0]?.a.length ?? 0);
  const reduce = useReducedMotion();
  const answer = items[open]?.a ?? "";
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (reduce) {
      setTyped(answer.length);
      return;
    }
    setTyped(0);
    let raf = 0;
    const start = performance.now();
    const step = (now: number) => {
      const count = Math.min(answer.length, Math.floor((now - start) / 9));
      setTyped(count);
      if (count < answer.length) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [answer, reduce]);

  const move = (index: number) => {
    const next = (index + items.length) % items.length;
    setOpen(next);
    tabs.current[next]?.focus();
  };

  return (
    <section className="s-section" id="faq" aria-labelledby="faq-title">
      <div className="s-container s-faq-grid">
        <Reveal>
          <p className="s-kicker">FAQ</p>
          <h2 id="faq-title" className="s-h2">Questions traders ask first.</h2>
          <p className="s-lead">Something else? <a href="/contact" className="s-link">Write to us</a> and a person replies.</p>
          <div className="s-cmds" role="tablist" aria-label="Questions" aria-orientation="vertical">
            {items.map((item, index) => (
              <button
                key={item.q}
                ref={(node) => void (tabs.current[index] = node)}
                type="button"
                role="tab"
                id={`faq-q-${index}`}
                aria-selected={open === index}
                aria-controls="faq-console"
                tabIndex={open === index ? 0 : -1}
                className={open === index ? "on" : undefined}
                onClick={() => setOpen(index)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") move(index + 1);
                  if (event.key === "ArrowUp") move(index - 1);
                }}
              >
                <span className="s-cmd-prompt" aria-hidden="true">›</span>
                {item.q}
              </button>
            ))}
          </div>
        </Reveal>
        <Reveal delay={0.1}>
          <div className="s-console s-glass" id="faq-console" role="tabpanel" aria-labelledby={`faq-q-${open}`}>
            <div className="s-console-bar" aria-hidden="true">
              <span className="s-term-dots"><i /><i /><i /></span>
              <span>undercandle ask</span>
            </div>
            <div className="s-console-body">
              <p className="s-console-cmd" aria-hidden="true"><span>$</span> undercandle ask &ldquo;{items[open]?.q}&rdquo;</p>
              <p className="s-sr">{answer}</p>
              <p className="s-console-out" aria-hidden="true">
                {answer.slice(0, typed)}
                <span className="s-caret" />
              </p>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}

/** Closing call to action: trades swirl into the button; the pointer pushes them around. */
export function Cta() {
  const signedIn = useSignedIn();
  const target = useRef<HTMLSpanElement>(null);
  return (
    <section className="s-section" id="newsletter" aria-labelledby="cta-title">
      <div className="s-container">
        <Reveal>
          <div className="s-cta s-cta-gravity s-glass">
            <GravityField target={target} className="s-cta-field" />
            <div className="s-cta-copy">
              <h2 id="cta-title" className="s-h2">Read the tape like the desks do.</h2>
              <p className="s-lead">Free during the beta. Sign in with Google and open the full terminal in seconds.</p>
              <div className="s-hero-ctas">
                <span ref={target} className="s-cta-target">
                  <ActionLink href={signedIn ? "/terminal" : "/login?return_to=/terminal"} label={signedIn ? "Open the terminal" : "Launch the terminal"} size="lg" magnetic />
                </span>
              </div>
              <div className="s-cta-news">
                <p>Or get release notes and order-flow research by email:</p>
                <NewsletterForm source="cta" />
              </div>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
