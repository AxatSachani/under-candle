import type { Metadata } from "next";
import { Reveal } from "../_components/motion";
import { PageHero } from "../_components/page-hero";
import { Cta } from "../_components/sections";
import { JsonLd, absolute, pageGraph, pageMetadata } from "../_components/seo";

const TITLE = "Order flow glossary: delta, CVD, POC and more";
const DESCRIPTION = "Plain definitions of the order-flow terms traders use: footprint charts, delta, CVD, point of control, imbalances, liquidity walls, absorption, sweeps and more.";

export const metadata: Metadata = pageMetadata({
  title: TITLE,
  description: DESCRIPTION,
  path: "/glossary",
  keywords: ["what is a footprint chart", "what is order flow", "delta in trading", "cumulative volume delta", "point of control", "absorption in trading", "liquidity sweep meaning"],
});

type Term = { id: string; term: string; definition: string; inApp: string };

const TERMS: Term[] = [
  { id: "order-flow", term: "Order flow", definition: "The stream of orders hitting a market: who is buying, who is selling and how aggressively. Price moves when one side runs out of willing counterparties. Reading order flow means watching that process directly instead of inferring it from the candles it leaves behind.", inApp: "Every chart in the terminal is built from recorded trades and the live order book." },
  { id: "aggressor", term: "Aggressor", definition: "The side that crossed the spread to get filled. A market buy lifts the ask, so the buyer is the aggressor. A market sell hits the bid. Every trade has exactly one aggressor. That is what footprint charts and delta count.", inApp: "Time and sales colours each print by its aggressor side." },
  { id: "footprint-chart", term: "Footprint chart", definition: "A candle split open by price. Each row shows how much volume traded at that price, separated into aggressive sells (at the bid) and aggressive buys (at the ask). Where a candle gives you four prices, a footprint shows the whole fight inside the bar.", inApp: "The default chart. Choose bid × ask or a per-bar volume profile with delta." },
  { id: "bid-x-ask", term: "Bid × ask", definition: "The way a footprint row is written: selling volume on the left, buying volume on the right. A row reading 120 × 45 means 120 BTC sold into the bid at that price while 45 BTC was bought at the ask.", inApp: "Shown in every footprint cell, sized in BTC." },
  { id: "delta", term: "Delta", definition: "Aggressive buying minus aggressive selling over a bar or a price row. Positive delta means buyers were pushing harder. Delta alone is noisy; it becomes useful when it disagrees with price.", inApp: "Printed under each footprint bar and as its own pane." },
  { id: "cvd", term: "Cumulative volume delta (CVD)", definition: "Delta added up over a session. Rising CVD with rising price says buyers are driving the move. Rising price with flat or falling CVD says the move lacks aggressive support.", inApp: "Session CVD is available as a pane under the chart." },
  { id: "point-of-control", term: "Point of control (POC)", definition: "The price with the most traded volume in a bar or session. Markets often return to it, because that is where the most business was done.", inApp: "Outlined in gold in every footprint bar. Untested session POCs from earlier days stay on the chart." },
  { id: "value-area", term: "Value area", definition: "The price range around the POC that holds about 70% of the volume. Trading outside it tells you price is exploring prices the market has not accepted yet.", inApp: "Value area high and low are drawn for each bar and the session profile." },
  { id: "imbalance", term: "Imbalance", definition: "A footprint row where one side heavily outweighs the other, usually by 3 to 1. It is compared diagonally (the ask at one price against the bid one row below) because that is how aggressive orders actually meet.", inApp: "Diagonal 3:1 imbalances are highlighted in green or red." },
  { id: "stacked-imbalance", term: "Stacked imbalance", definition: "Three or more imbalances on the same side in consecutive rows. It marks a zone where one side was clearly in control, which often acts as support or resistance later.", inApp: "Stacked zones are drawn as bands that extend to the right." },
  { id: "liquidity-heatmap", term: "Liquidity heatmap", definition: "A picture of the order book over time. Each cell is the size resting at one price at one moment, coloured by how big it is. It shows where orders were waiting before price got there.", inApp: "1,000 levels a side recorded every two seconds, in seven styles." },
  { id: "liquidity-wall", term: "Liquidity wall", definition: "An unusually large resting order or cluster of orders at one price. Walls can slow price down or stop it. They can also vanish before price arrives.", inApp: "Walls show their size in BTC and USD." },
  { id: "pulled-wall", term: "Pulled wall", definition: "A wall that disappeared before price traded into it. Large orders are sometimes placed to influence other traders and then cancelled, so it matters whether a wall was filled or pulled.", inApp: "The Wall lines style marks walls that were traded into with a dot and pulled walls with a cross." },
  { id: "absorption", term: "Absorption", definition: "Heavy aggressive volume that fails to move price. Sellers keep hitting a level, yet price holds because a larger passive buyer is soaking it all up. It often shows up at turning points.", inApp: "Detected on closed bars: a new 10-bar extreme, one row with 2.5× the average volume, 60% one-sided and a close at least 40% off the extreme." },
  { id: "exhaustion", term: "Exhaustion", definition: "Aggression that fades into the edge of a bar. Buying shrinks row by row toward the high until almost nothing trades at the top. The push simply ran out of buyers.", inApp: "Flagged when the top row's buying is 10% or less of the bar's largest buying row." },
  { id: "liquidity-sweep", term: "Liquidity sweep", definition: "Price runs beyond an obvious high or low, triggers the stop orders resting there and then closes back inside. The move was fuelled by stops rather than new conviction.", inApp: "Flagged when a bar exceeds the prior 20-bar high or low and closes back inside it." },
  { id: "trapped-traders", term: "Trapped traders", definition: "Aggressive traders who entered at a bad price just before the market turned against them. When they give up and exit, they add fuel to the move away from them.", inApp: "Flagged when price closes back through a recent zone of stacked aggressive orders." },
  { id: "delta-divergence", term: "Delta divergence", definition: "Price makes a new high on negative delta (or a new low on positive delta). It is moving one way while the aggressive flow points the other.", inApp: "Flagged on new 20-bar extremes where delta opposes the move by at least 10% of volume." },
  { id: "time-and-sales", term: "Time and sales (the tape)", definition: "The raw list of every trade: time, price, size and aggressor side. Tape reading means watching its speed and size to judge urgency.", inApp: "Shown beside the chart, with large prints highlighted and fills of one order grouped." },
  { id: "market-depth", term: "Market depth chart", definition: "Cumulative resting size on each side of the current price. The bid side steps down to the left and the ask side steps up to the right. Tall steps are walls.", inApp: "The depth ladder shows resting size and session volume per price." },
];

export default function GlossaryPage() {
  const termSet = {
    "@type": "DefinedTermSet",
    "@id": `${absolute("/glossary")}#terms`,
    name: "Order flow glossary",
    hasDefinedTerm: TERMS.map((item) => ({ "@type": "DefinedTerm", "@id": `${absolute("/glossary")}#${item.id}`, name: item.term, description: item.definition, url: `${absolute("/glossary")}#${item.id}`, inDefinedTermSet: `${absolute("/glossary")}#terms` })),
  };
  return (
    <>
      <JsonLd data={pageGraph({ path: "/glossary", name: TITLE, description: DESCRIPTION, crumbs: [{ name: "Glossary", path: "/glossary" }], extra: [termSet] })} />
      <PageHero kicker="Glossary" crumbs={[{ name: "Glossary", path: "/glossary" }]} title={<>Order flow, <span className="s-grad">in plain words.</span></>}>
        {TERMS.length} terms you will meet on a footprint chart or a liquidity heatmap. Each one says what it means and where you see it in Undercandle.
      </PageHero>
      <section className="s-section tight" aria-label="Glossary terms">
        <div className="s-container s-glossary">
          <nav className="s-glossary-index s-glass" aria-label="Terms">
            <p>Jump to</p>
            <ul>
              {TERMS.map((item) => (
                <li key={item.id}><a href={`#${item.id}`}>{item.term}</a></li>
              ))}
            </ul>
          </nav>
          <div className="s-glossary-list">
            {TERMS.map((item) => (
              <Reveal key={item.id} y={16}>
                <article id={item.id} className="s-term s-glass">
                  <h2>{item.term}</h2>
                  <p>{item.definition}</p>
                  <p className="s-term-app"><b>In Undercandle:</b> {item.inApp}</p>
                </article>
              </Reveal>
            ))}
          </div>
        </div>
      </section>
      <Cta />
    </>
  );
}
