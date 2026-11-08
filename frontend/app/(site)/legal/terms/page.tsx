import type { Metadata } from "next";
import { SITE } from "../../_components/site-config";
import { pageMetadata } from "../../_components/seo";
import { LegalPage } from "../legal-page";

export const metadata: Metadata = pageMetadata({ title: "Terms of service", description: "The terms for using the Undercandle website and order-flow terminal: accounts, acceptable use, market data and liability.", path: "/legal/terms" });

export default function TermsPage() {
  return (
    <LegalPage path="/legal/terms" title="Terms of service" intro="The rules for using the Undercandle website and terminal.">
      <h2>1. Who we are</h2>
      <p>The service is operated by {SITE.legalEntity} (&ldquo;we&rdquo;, &ldquo;us&rdquo;). You can reach us at <a href={`mailto:${SITE.contactEmail}`}>{SITE.contactEmail}</a>.</p>

      <h2>2. The service</h2>
      <p>Undercandle is a market-analytics tool. It displays and analyses public market data (executed trades and order-book depth) for the markets it covers. It is <strong>analytics only</strong>: it does not execute orders, hold funds, connect to your exchange account or ask for exchange API keys.</p>
      <p>During the beta the service is provided free of charge and may change, be interrupted or be withdrawn. We will announce paid plans before any charge applies.</p>

      <h2>3. Your account</h2>
      <ul>
        <li>You sign in with a Google account. You must be at least 18 years old and able to enter a binding agreement.</li>
        <li>You are responsible for activity on your account and for keeping your Google account secure.</li>
        <li>We may suspend or close accounts that breach these terms or put the service or other users at risk.</li>
      </ul>

      <h2>4. Acceptable use</h2>
      <p>You agree not to:</p>
      <ul>
        <li>scrape, bulk-download or resell data from the service;</li>
        <li>use the service to build a competing data product;</li>
        <li>circumvent rate limits, access controls or security measures;</li>
        <li>probe the service for vulnerabilities without our written permission;</li>
        <li>interfere with the service&apos;s operation or other users&apos; use of it;</li>
        <li>use the service in breach of any law or exchange rule that applies to you.</li>
      </ul>

      <h2>5. Market data</h2>
      <p>Market data originates from third-party exchanges. We record and process it carefully, but data can be delayed, incomplete or wrong. Exchange or network outages are the usual cause. The terminal marks them where it can detect them. Signals and statistics are computed by published rules on that data and are provided for information only.</p>

      <h2>6. No investment advice</h2>
      <p>Nothing in the service is investment, financial, legal or tax advice. Nor is it a recommendation to buy or sell any asset. Trading derivatives carries a high risk of loss. Read the <a href="/legal/risk">risk disclosure</a>.</p>

      <h2>7. Intellectual property</h2>
      <p>The software, design and content of the service belong to us or our licensors. We grant you a personal, non-transferable licence to use the service for your own analysis while these terms apply.</p>

      <h2>8. Disclaimers and liability</h2>
      <p>The service is provided &ldquo;as is&rdquo; and &ldquo;as available&rdquo;. To the extent the law allows, we disclaim all warranties and are not liable for indirect or consequential loss, trading losses or loss of profit or data arising from your use of the service. Nothing in these terms limits liability that cannot be limited by law.</p>

      <h2>9. Changes and termination</h2>
      <p>We may update these terms; material changes will be announced on the website or by email before they take effect. You can stop using the service and ask us to delete your account at any time.</p>

      <h2>10. Governing law</h2>
      <p>These terms are governed by the laws of {SITE.jurisdiction}, without regard to conflict-of-law rules.</p>
    </LegalPage>
  );
}
