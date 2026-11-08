import type { Metadata } from "next";
import { pageMetadata } from "../../_components/seo";
import { LegalPage } from "../legal-page";

export const metadata: Metadata = pageMetadata({ title: "Cookie policy", description: "Undercandle sets two strictly necessary cookies for signing in. No analytics cookies and no advertising cookies.", path: "/legal/cookies" });

export default function CookiesPage() {
  return (
    <LegalPage path="/legal/cookies" title="Cookie policy" intro="Two strictly necessary cookies for signing in. No tracking.">
      <h2>Cookies we set</h2>
      <div className="s-table-wrap" style={{ marginTop: 12 }}>
        <table className="s-compare-table">
          <thead>
            <tr><th scope="col">Name</th><th scope="col">Purpose</th><th scope="col">Duration</th><th scope="col">Type</th></tr>
          </thead>
          <tbody>
            <tr><td><code>ofi_session</code></td><td>Keeps you signed in. HttpOnly, Secure, SameSite=Lax; it holds a random token. Only its hash is stored on our servers.</td><td>30 days or until you sign out</td><td>Strictly necessary</td></tr>
            <tr><td><code>ofi_signed_in</code></td><td>Tells the website you have a session, so the menu shows &ldquo;Open terminal&rdquo; instead of &ldquo;Sign in&rdquo;. It holds only the value 1: no token and no personal data.</td><td>30 days or until you sign out</td><td>Strictly necessary</td></tr>
          </tbody>
        </table>
      </div>

      <h2>Local storage</h2>
      <p>The terminal saves your display preferences (interval, row size, layers, panes and similar) in your browser&apos;s local storage so the chart opens the way you left it. Signed-in users also have them saved to their account. Nothing in local storage is used to track you.</p>

      <h2>No analytics or advertising cookies</h2>
      <p>We do not use analytics, advertising or social-media tracking cookies, so there is nothing to opt out of. If that ever changes, we will ask for your consent first.</p>

      <h2>Third parties</h2>
      <p>When you choose &ldquo;Sign in with Google&rdquo;, Google sets its own cookies on its sign-in pages under its own policies.</p>

      <h2>Managing cookies</h2>
      <p>You can delete cookies in your browser settings at any time. Deleting <code>ofi_session</code> signs you out.</p>
    </LegalPage>
  );
}
