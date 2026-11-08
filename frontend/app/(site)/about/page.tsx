import type { Metadata } from "next";
import { Reveal } from "../_components/motion";
import { PageHero } from "../_components/page-hero";
import { JsonLd, pageGraph, pageMetadata } from "../_components/seo";
import { Cta } from "../_components/sections";
import { ScrollWordReveal } from "../_components/scroll-word-reveal";
import { Pipeline, SpotlightGrid } from "./about-fx";

const TITLE = "About: order flow without the guesswork";
const DESCRIPTION = "Why we built Undercandle, an order-flow terminal on exact trade data. Plus the principles behind every chart it draws.";

export const metadata: Metadata = pageMetadata({ title: TITLE, description: DESCRIPTION, path: "/about", keywords: ["about Undercandle", "exact market data", "order flow analytics"] });

const VALUES = [
  { title: "Exact, not estimated", text: "Trades are stored with 1e-8 arithmetic and recovered by trade ID after any reconnect. The order book is rebuilt from a snapshot plus every diff. If an update is missed, it resyncs at once.", icon: "M4 12h4l3-8 4 16 3-8h2" },
  { title: "No guesses on screen", text: "We do not show model-estimated liquidation heatmaps or repainting indicators. When something is a heuristic, such as whether a wall was pulled, we say exactly what it is based on.", icon: "M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z" },
  { title: "Your account, your data", text: "Sign-in is Google OAuth with server-side sessions; only hashes of session tokens are stored. We never ask for exchange keys and never place orders.", icon: "M6 10V8a6 6 0 1112 0v2M5 10h14v10H5z" },
  { title: "Rules you can read", text: "Every signal has published detection rules and stores the evidence that triggered it, so you can check it and backtest it.", icon: "M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" },
  { title: "Calm under failure", text: "Feed outages are shaded on the chart and book gaps are labelled. While it reconnects, the last data stays on screen.", icon: "M3 12a9 9 0 1018 0 9 9 0 00-18 0zm9-5v5l3 2" },
  { title: "Built to be fast", text: "Pre-built per-minute rollups and a closed-day bar cache make a month of research come back in seconds.", icon: "M13 2L4 14h7l-1 8 9-12h-7z" },
];

export default function AboutPage() {
  return (
    <>
      <JsonLd data={pageGraph({ path: "/about", name: TITLE, description: DESCRIPTION, type: "AboutPage", crumbs: [{ name: "About", path: "/about" }] })} />
      <PageHero kicker="About" crumbs={[{ name: "About", path: "/about" }]} title={<>Order flow, <span className="s-grad">without the guesswork.</span></>}>
        Candles compress thousands of trades into four numbers. We built a terminal that keeps every one of them, plus the order book they traded against. Now you can see who moved price and who absorbed it.
      </PageHero>
      <ScrollWordReveal
        id="about-statement"
        kicker="Why it exists"
        text="A candle tells you where price went. It never tells you who pushed it, who stood in the way or who gave up. Those answers live in the trades and the order book. So we keep every trade and every level of the book. Exactly."
        accents={["who", "pushed", "stood", "gave", "exactly"]}
      />
      <section className="s-section tight" aria-labelledby="principles">
        <div className="s-container">
          <Reveal className="s-section-head">
            <p className="s-kicker">Principles</p>
            <h2 id="principles" className="s-h2">What we will not compromise on.</h2>
          </Reveal>
          <SpotlightGrid className="s-values">
            {VALUES.map((value, index) => (
              <Reveal key={value.title} delay={index * 0.05} className="s-value s-glass">
                <span className="s-value-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="20" height="20"><path d={value.icon} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </span>
                <h3>{value.title}</h3>
                <p>{value.text}</p>
              </Reveal>
            ))}
          </SpotlightGrid>
        </div>
      </section>
      <section className="s-section tight" aria-labelledby="how-built">
        <div className="s-container">
          <Reveal className="s-section-head">
            <p className="s-kicker">Under the hood</p>
            <h2 id="how-built" className="s-h2">How it is built.</h2>
            <p className="s-lead">A single real-time pipeline from the exchange to your screen, designed so the numbers on the chart can be traced back to individual trades. Pick a stage.</p>
          </Reveal>
          <Reveal>
            <Pipeline />
          </Reveal>
        </div>
      </section>
      <Cta />
    </>
  );
}
