import type { Metadata } from "next";
import { Compare } from "./_components/compare";
import { FAQS } from "./_components/content";
import { ExplodedTerminal } from "./_components/exploded-terminal";
import { Film } from "./_components/film/film";
import { Preloader } from "./_components/preloader";
import { ScrollWordReveal } from "./_components/scroll-word-reveal";
import { Cta, Faq, Pricing, Stats } from "./_components/sections";
import { JsonLd, faqNode, pageGraph, pageMetadata } from "./_components/seo";
import { SITE } from "./_components/site-config";
import { SignalExplorer } from "./_components/signal-explorer";
import { Ticker } from "./_components/ticker";

const TITLE = "Undercandle: footprint charts and liquidity heatmaps for BTC";

export const metadata: Metadata = pageMetadata({
  title: TITLE,
  absoluteTitle: true,
  description: SITE.description,
  path: "/",
  keywords: ["bitcoin order flow", "BTC footprint chart", "crypto liquidity heatmap"],
});

export default function Home() {
  return (
    <>
      <JsonLd data={pageGraph({ path: "/", name: TITLE, description: SITE.description, extra: [faqNode("/", FAQS)] })} />
      <Preloader />
      <Film />
      <ScrollWordReveal
        id="home-statement"
        kicker="What candles leave out"
        text="Price is the last thing to move. First the book thins. Then the tape speeds up. Then someone gives up and the candle prints. Undercandle shows you all three while they happen."
        accents={["book", "tape", "gives", "Undercandle"]}
      />
      <Ticker />
      <ExplodedTerminal />
      <SignalExplorer />
      <Compare />
      <Stats />
      <Pricing />
      <Faq />
      <Cta />
    </>
  );
}
