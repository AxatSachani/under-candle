import type { Metadata } from "next";
import { Reveal } from "../_components/motion";
import { PageHero } from "../_components/page-hero";
import { JsonLd, pageGraph, pageMetadata } from "../_components/seo";
import { SITE } from "../_components/site-config";

const TITLE = "Legal: terms, privacy, risk and cookies";
const DESCRIPTION = "The documents that govern Undercandle: terms of service, privacy policy, risk disclosure and cookie policy.";

export const metadata: Metadata = pageMetadata({ title: TITLE, description: DESCRIPTION, path: "/legal" });

const DOCS = [
  { href: "/legal/terms", title: "Terms of service", text: "Accounts, acceptable use, market data and the limits of our liability." },
  { href: "/legal/privacy", title: "Privacy policy", text: "What we collect and why, how long we keep it and how to use your rights." },
  { href: "/legal/risk", title: "Risk disclosure", text: "Leveraged derivatives can lose you money fast. Read this before trading on any signal." },
  { href: "/legal/cookies", title: "Cookie policy", text: "Three cookies for signing in. No analytics and no advertising cookies." },
];

export default function LegalIndex() {
  return (
    <>
      <JsonLd data={pageGraph({ path: "/legal", name: TITLE, description: DESCRIPTION, type: "CollectionPage", crumbs: [{ name: "Legal", path: "/legal" }] })} />
      <PageHero kicker="Legal" crumbs={[{ name: "Legal", path: "/legal" }]} title="The fine print, in plain English.">
        Four short documents. Last updated {SITE.legalUpdated}.
      </PageHero>
      <section className="s-section tight">
        <div className="s-container s-legal-index">
          {DOCS.map((doc, index) => (
            <Reveal key={doc.href} delay={index * 0.05}>
              <a href={doc.href} className="s-channel s-glass s-legal-card">
                <h2>{doc.title}</h2>
                <p>{doc.text}</p>
                <span>Read the {doc.title.toLowerCase()}</span>
              </a>
            </Reveal>
          ))}
        </div>
      </section>
    </>
  );
}
