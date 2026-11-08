import type { Metadata } from "next";
import { Reveal } from "../_components/motion";
import { PageHero } from "../_components/page-hero";
import { JsonLd, faqNode, pageGraph, pageMetadata } from "../_components/seo";
import { Cta, Faq, Pricing } from "../_components/sections";

const TITLE = "Pricing: free during the beta";
const DESCRIPTION = "Undercandle is free while in beta: every feature, no card on file. Pro and Desk plans are planned, with pricing announced before anything changes.";

export const metadata: Metadata = pageMetadata({ title: TITLE, description: DESCRIPTION, path: "/pricing", keywords: ["order flow software price", "free footprint chart", "free liquidity heatmap"] });

const ROWS: [string, string, string, string][] = [
  ["Footprint, liquidity map and all seven styles", "✓", "✓", "✓"],
  ["Five order-flow signals with evidence", "✓", "✓", "✓"],
  ["Replay up to 300×", "✓", "✓", "✓"],
  ["Research: signal stats and backtests", "✓", "✓", "✓"],
  ["Price and signal alerts", "✓", "✓", "✓"],
  ["Markets", "BTCUSDT perpetual", "More markets", "Custom"],
  ["Stored history for research", "As recorded", "Longer", "Custom"],
  ["Signal sensitivity presets", "✕", "✓", "✓"],
  ["Shared workspaces and data export", "✕", "✕", "✓"],
  ["Support", "Email", "Priority", "Dedicated"],
];

const PRICING_FAQ = [
  { q: "Is the beta really free?", a: "Yes. Every feature in the terminal is available while the product is in beta. You only need a Google account to sign in." },
  { q: "What happens when the beta ends?", a: "Pro pricing will be announced to the newsletter and on this page before it applies. Nothing is charged automatically: there is no card on file." },
  { q: "Do you hold funds or need exchange keys?", a: "Never. The platform is analytics only and never asks for exchange API keys." },
  { q: "Can my team use it together?", a: "The Desk plan is for teams and funds. Tell us what you need on the contact page." },
];

export default function PricingPage() {
  return (
    <>
      <JsonLd data={pageGraph({ path: "/pricing", name: TITLE, description: DESCRIPTION, crumbs: [{ name: "Pricing", path: "/pricing" }], extra: [faqNode("/pricing", PRICING_FAQ)] })} />
      <PageHero kicker="Pricing" crumbs={[{ name: "Pricing", path: "/pricing" }]} title={<>Free while in beta. <span className="s-dim">Honest pricing after.</span></>}>
        No card and no trial clock. Use the full terminal now. We will announce Pro pricing before anything changes.
      </PageHero>
      <Pricing heading={false} />
      <section className="s-section tight" aria-labelledby="compare-plans">
        <div className="s-container">
          <Reveal>
            <h2 id="compare-plans" className="s-h2" style={{ fontSize: "clamp(26px, 3vw, 38px)", marginBottom: 24 }}>Compare plans</h2>
            <p className="s-swipe-hint" aria-hidden="true">Swipe sideways to compare every plan</p>
            <div className="s-table-wrap s-glass">
              <table className="s-compare-table">
                <thead>
                  <tr><th scope="col">Feature</th><th scope="col">Beta</th><th scope="col">Pro</th><th scope="col">Desk</th></tr>
                </thead>
                <tbody>
                  {ROWS.map(([feature, ...plans]) => (
                    <tr key={feature}>
                      <th scope="row" style={{ fontWeight: 500 }}>{feature}</th>
                      {plans.map((value, index) => <td key={index} className={value === "✓" ? "yes" : undefined}>{value === "✓" ? <span aria-label="Included">✓</span> : value === "✕" ? <span className="no" aria-label="Not included">✕</span> : value}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="s-lead" style={{ fontSize: 14 }}>Pro and Desk are planned; their features and limits may change before launch.</p>
          </Reveal>
        </div>
      </section>
      <Faq items={PRICING_FAQ} />
      <Cta />
    </>
  );
}
