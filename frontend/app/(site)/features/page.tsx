import type { Metadata } from "next";
import type { ReactNode } from "react";
import { MiniAlerts, MiniFootprint, MiniHeat, MiniLadder, MiniReplay, MiniSignals } from "../_components/bento";
import { Compare } from "../_components/compare";
import { PageHero } from "../_components/page-hero";
import { JsonLd, pageGraph, pageMetadata } from "../_components/seo";
import { Cta } from "../_components/sections";
import { SignalExplorer } from "../_components/signal-explorer";
import { StylesGallery } from "../_components/styles-gallery";
import { Showcase } from "./showcase";

const TITLE = "Footprint charts, liquidity heatmap and signals";
const DESCRIPTION = "Footprint charts, a seven-style liquidity heatmap, order-flow signals, replay, backtests and alerts for BTC perpetuals. Built on exact trade and order-book data.";

export const metadata: Metadata = pageMetadata({
  title: TITLE,
  description: DESCRIPTION,
  path: "/features",
  keywords: ["footprint chart software", "order book heatmap", "market replay", "crypto backtesting", "volume profile"],
});

const FEATURES: { title: string; text: string; points: string[]; visual: ReactNode }[] = [
  {
    title: "Footprint charts",
    text: "Every bar opens into rows of executed volume, split into aggressive sells at the bid and buys at the ask.",
    points: ["Bid × ask or per-bar profile with delta", "Diagonal 3:1 imbalances and stacked imbalance zones", "Bar POC, value area and session volume profile", "Row sizes from $0.10 to $100, always whole tick multiples"],
    visual: <MiniFootprint />,
  },
  {
    title: "Liquidity map",
    text: "The full order book, 1,000 levels a side, kept in sync from the exchange diff stream. It is recorded every two seconds and drawn behind the traded price.",
    points: ["Seven styles: Heat, Thermal, Bid / Ask, Walls, Levels, Wall lines, Depth bands", "Wall sizes in BTC and USD; whether price traded into them or they were pulled", "Book depth ±0.1% pane with the bid/ask imbalance", "Big-trade bubbles at their average fill price"],
    visual: <MiniHeat />,
  },
  {
    title: "Depth ladder and time & sales",
    text: "The current book and the tape beside the chart, updated live over a single WebSocket.",
    points: ["Resting size and session volume sold and bought per row", "Walls outlined at 3× the average row", "Every trade with aggressor side; fills of one order grouped", "Large prints highlighted"],
    visual: <MiniLadder />,
  },
  {
    title: "Order-flow signals",
    text: "Absorption, exhaustion, trapped traders, liquidity sweeps and delta divergence, each with the numbers that triggered it.",
    points: ["Detected on closed bars; forming bars marked provisional", "Checked against the higher-timeframe flow", "Resting liquidity at the level attached as evidence", "Absorption as its own layer, on footprint or liquidity map"],
    visual: <MiniSignals />,
  },
  {
    title: "Replay",
    text: "Step back to any moment and play the market forward exactly as it traded: chart, tape, book and signals.",
    points: ["Presets or an exact time", "1× to 300× speed, step bar by bar", "Signals only use data up to the replay clock", "Jump from a research trade straight into its replay"],
    visual: <MiniReplay />,
  },
  {
    title: "Alerts and research",
    text: "Get told when price or flow does what you are waiting for. Then test whether it was worth the wait.",
    points: ["Price and signal alerts, on screen and on your desktop", "Signal statistics: hit rates and forward returns per horizon", "Backtests with stops, targets, fees and slippage", "Save and reload research runs"],
    visual: <MiniAlerts />,
  },
];

export default function FeaturesPage() {
  return (
    <>
      <JsonLd data={pageGraph({ path: "/features", name: TITLE, description: DESCRIPTION, crumbs: [{ name: "Features", path: "/features" }] })} />
      <PageHero kicker="Features" crumbs={[{ name: "Features", path: "/features" }]} title={<>A complete order-flow terminal. <span className="s-grad">Built on exact data.</span></>}>
        Everything is computed from recorded trades and the exchange order book. No estimated liquidation clusters. No repainting indicators. No black boxes.
      </PageHero>
      <Showcase features={FEATURES} />
      <StylesGallery />
      <SignalExplorer />
      <Compare />
      <Cta />
    </>
  );
}
