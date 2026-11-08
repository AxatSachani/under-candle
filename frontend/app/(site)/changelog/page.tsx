import type { Metadata } from "next";
import { ReadingProgress } from "../_components/fx/reading-progress";
import { Reveal } from "../_components/motion";
import { PageHero } from "../_components/page-hero";
import { JsonLd, pageGraph, pageMetadata } from "../_components/seo";
import { NewsletterForm } from "../_components/newsletter-form";
import { Timeline } from "./timeline";

const TITLE = "Changelog: every release";
const DESCRIPTION = "What shipped in Undercandle, release by release: footprint engine, order-book heatmap, signals, replay, research and the seven liquidity map styles.";

export const metadata: Metadata = pageMetadata({ title: TITLE, description: DESCRIPTION, path: "/changelog", keywords: ["Undercandle updates", "release notes"] });

/** Release notes, summarised from the project's history. */
const RELEASES: { date: string; title: string; tag?: string; items: string[] }[] = [
  {
    date: "8 Nov 2026", title: "Liquidity map styles, chart toolbar and calmer errors", tag: "Latest",
    items: [
      "Seven liquidity map styles: Heat, Thermal, Bid / Ask, Walls, Levels (swing highs and lows until swept), Wall lines and Depth bands",
      "Wall sizes in BTC and USD, plus whether price traded into a wall or it was pulled",
      "Book depth ±0.1% pane with the bid/ask imbalance",
      "Layers, panes and styles as one-click toggles with tooltips everywhere",
      "Absorption as its own layer; big-trade markers on the footprint",
      "Network and server errors no longer surface as raw messages; the chart reconnects quietly",
    ],
  },
  {
    date: "7 Nov 2026", title: "Production readiness",
    items: ["Saved research runs", "Order-book retention controls", "Deployment guide and automated backups"],
  },
  {
    date: "7 Nov 2026", title: "Session VWAP and naked POCs",
    items: ["Session VWAP with ±1σ and ±2σ bands", "Earlier sessions' untested points of control"],
  },
  {
    date: "7 Nov 2026", title: "Terminal redesign",
    items: ["One-screen layout with layers and panes", "Standard chart controls: wheel, pinch, axis drag, keyboard"],
  },
  {
    date: "7 Nov 2026", title: "Full-depth order book",
    items: ["Local book from a REST snapshot plus the diff stream, resynced on any gap", "1,000 levels a side recorded every two seconds"],
  },
  {
    date: "7 Nov 2026", title: "Accounts and fast history",
    items: ["Google sign-in with server-side sessions", "Per-user alerts and settings", "Per-minute rollups and a closed-day bar cache for fast research", "Binance archive import for history"],
  },
  {
    date: "6 Nov 2026", title: "Replay, research and alerts",
    items: ["Binance USD-M market", "Replay from any moment at up to 300×", "Signal statistics and backtests", "Price and signal alerts"],
  },
  {
    date: "6 Nov 2026", title: "Order-flow signals",
    items: ["Absorption, exhaustion, trapped traders, liquidity sweeps and delta divergence", "Higher-timeframe context and evidence on every signal"],
  },
  {
    date: "6 Nov 2026", title: "Order book, heatmap and CVD",
    items: ["Order-book heatmap, session CVD, depth ladder and time & sales"],
  },
  {
    date: "5 Nov 2026", title: "Footprint engine",
    items: ["Footprint bars with imbalances, stacked zones and value areas", "Reliable ingestion with trade-ID gap recovery", "Row sizes as whole multiples of the price tick"],
  },
];

export default function ChangelogPage() {
  return (
    <>
      <ReadingProgress />
      <JsonLd data={pageGraph({ path: "/changelog", name: TITLE, description: DESCRIPTION, type: "CollectionPage", crumbs: [{ name: "Changelog", path: "/changelog" }] })} />
      <PageHero kicker="Changelog" crumbs={[{ name: "Changelog", path: "/changelog" }]} title={<>Shipping, <span className="s-grad">in the open.</span></>}>
        Every release, newest first. Subscribe below to get these by email.
      </PageHero>
      <section className="s-section tight">
        <div className="s-container" style={{ maxWidth: 860 }}>
          <Timeline releases={RELEASES} />
          <Reveal className="s-channel s-glass" >
            <div style={{ marginTop: 30 }}>
              <h3 style={{ fontSize: 18, marginBottom: 12 }}>Get release notes by email</h3>
              <NewsletterForm source="changelog" />
            </div>
          </Reveal>
        </div>
      </section>
    </>
  );
}
