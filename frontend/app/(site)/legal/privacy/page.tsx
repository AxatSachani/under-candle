import type { Metadata } from "next";
import { SITE } from "../../_components/site-config";
import { pageMetadata } from "../../_components/seo";
import { LegalPage } from "../legal-page";

export const metadata: Metadata = pageMetadata({ title: "Privacy policy", description: "What personal data Undercandle collects, why, how long it is kept and how to use your rights. No trackers and no ad cookies.", path: "/legal/privacy" });

export default function PrivacyPage() {
  return (
    <LegalPage path="/legal/privacy" title="Privacy policy" intro="What personal data we collect and why, how long we keep it and the rights you have.">
      <h2>1. Controller</h2>
      <p>{SITE.legalEntity} is responsible for the personal data described here. Privacy questions and requests: <a href={`mailto:${SITE.privacyEmail}`}>{SITE.privacyEmail}</a>.</p>

      <h2>2. What we collect</h2>
      <ul>
        <li><strong>Account data</strong> from Google sign-in: your Google account identifier, email address, name and profile picture URL.</li>
        <li><strong>Session data</strong>: a hash of your session token (the token itself is only in your browser&apos;s cookie), its expiry, the browser user agent and IP address at sign-in and when it was last used.</li>
        <li><strong>Data you create</strong>: terminal settings, saved research runs and your price and signal alerts with their history.</li>
        <li><strong>Newsletter</strong>: your email address and where you subscribed (for example, the footer).</li>
        <li><strong>Contact form</strong>: your name, email, optional company, topic and message.</li>
        <li><strong>Abuse prevention</strong>: website form submissions are counted per IP address for up to one hour to limit spam. These counters are not linked to your account and expire automatically.</li>
      </ul>
      <p>We do not use advertising or analytics trackers. During the beta we never ask for exchange API keys or payment card details.</p>

      <h2>3. Why we use it</h2>
      <ul>
        <li>To provide the service and your account (performance of a contract).</li>
        <li>To keep the service secure, prevent abuse and fix problems (legitimate interests).</li>
        <li>To send release notes and research if you subscribed (consent, which you can withdraw at any time).</li>
        <li>To answer messages you send us (legitimate interests or steps prior to a contract).</li>
      </ul>

      <h2>4. Who we share it with</h2>
      <p>We do not sell personal data. We share it only with service providers who process it on our behalf (Google for sign-in, plus our hosting and email providers) under contracts that require them to protect it. Beyond that, we share it with authorities only where the law requires.</p>

      <h2>5. How long we keep it</h2>
      <ul>
        <li>Account and created data: while your account exists; deleted within 30 days of account deletion, except where the law requires longer.</li>
        <li>Sessions: until they expire (30 days) or you sign out.</li>
        <li>Newsletter: until you unsubscribe.</li>
        <li>Contact messages: up to 24 months, unless needed longer for an ongoing matter.</li>
      </ul>

      <h2>6. Security</h2>
      <p>Sign-in uses Google OAuth with PKCE; sessions are random 256-bit tokens in HttpOnly, Secure, SameSite cookies. Only their hashes are stored. Traffic is encrypted in transit. Databases are not exposed to the internet.</p>

      <h2>7. Your rights</h2>
      <p>Depending on where you live, you may have the right to access, correct, delete or export your data, to object to or restrict its use and to withdraw consent. Email <a href={`mailto:${SITE.privacyEmail}`}>{SITE.privacyEmail}</a>; we will respond within one month. You may also complain to your data-protection authority.</p>

      <h2>8. International transfers</h2>
      <p>Our providers may process data outside your country. Where required, transfers are protected by appropriate safeguards such as standard contractual clauses.</p>

      <h2>9. Children</h2>
      <p>The service is not intended for anyone under 18. We do not knowingly collect their data.</p>

      <h2>10. Changes</h2>
      <p>We will post changes here and, for material changes, notify you by email or in the app.</p>
    </LegalPage>
  );
}
