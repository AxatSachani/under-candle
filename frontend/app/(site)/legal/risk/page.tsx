import type { Metadata } from "next";
import { pageMetadata } from "../../_components/seo";
import { LegalPage } from "../legal-page";

export const metadata: Metadata = pageMetadata({ title: "Risk disclosure", description: "Trading crypto derivatives carries a high risk of loss. How to read Undercandle signals, backtests and order-book data safely.", path: "/legal/risk" });

export default function RiskPage() {
  return (
    <LegalPage path="/legal/risk" title="Risk disclosure" intro="Please read this before using any analysis from the service in your trading.">
      <h2>Trading carries a high risk of loss</h2>
      <p>Cryptocurrency derivatives such as perpetual futures are complex, leveraged and highly volatile. You can lose more than you expect, quickly, including through liquidation. Only trade with money you can afford to lose.</p>

      <h2>Analytics, not advice</h2>
      <p>Undercandle provides market data visualisation and analysis. It does not know your financial situation, objectives or risk tolerance. Nothing it shows is a recommendation to trade, including signals, statistics, backtests, levels and alerts. Consider independent professional advice.</p>

      <h2>Signals and backtests have limits</h2>
      <ul>
        <li>Signals are detected by fixed rules on historical and live data. A rule that worked in the past may not work in the future.</li>
        <li>Backtests are simulations. They model fees and slippage with assumptions and cannot capture every real-world effect, such as queue position, partial fills or extreme volatility.</li>
        <li>Forming (provisional) bars can change until they close.</li>
      </ul>

      <h2>Order-book data is not a promise of liquidity</h2>
      <p>Resting orders can be cancelled at any moment. A wall shown on the liquidity map may disappear before price reaches it; the terminal marks walls that were pulled, but cannot predict them.</p>

      <h2>Data and service availability</h2>
      <p>Exchange data can be delayed, incomplete or erroneous. The service can also be interrupted. The terminal marks feed outages and book gaps it can detect, but you should not rely on it as your only source of information or for time-critical decisions.</p>
    </LegalPage>
  );
}
