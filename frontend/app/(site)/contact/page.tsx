import type { Metadata } from "next";
import { Reveal } from "../_components/motion";
import { PageHero } from "../_components/page-hero";
import { JsonLd, pageGraph, pageMetadata } from "../_components/seo";
import { SITE } from "../_components/site-config";
import { ContactForm } from "./contact-form";

const TITLE = "Contact us";
const DESCRIPTION = "Questions about the data, desk plans, support, partnerships or press. A real person reads every message and replies.";

export const metadata: Metadata = pageMetadata({ title: TITLE, description: DESCRIPTION, path: "/contact", keywords: ["Undercandle support", "order flow software for trading desks"] });

export default function ContactPage() {
  return (
    <>
      <JsonLd data={pageGraph({ path: "/contact", name: TITLE, description: DESCRIPTION, type: "ContactPage", crumbs: [{ name: "Contact", path: "/contact" }] })} />
      <PageHero kicker="Contact" crumbs={[{ name: "Contact", path: "/contact" }]} title={<>Talk to the people <span className="s-grad">who build it.</span></>}>
        Questions about the data, a plan for your desk, a bug or a partnership idea? Send it here and a person replies.
      </PageHero>
      <section className="s-section tight">
        <div className="s-container s-contact">
          <Reveal>
            <ContactForm />
          </Reveal>
          <div className="s-channels">
            {[
              { title: "Desk and team plans", text: "Shared workspaces, data export and onboarding for funds and trading teams.", link: "/contact?topic=sales", label: "Choose “Desk / team plan”" },
              { title: "Support", text: "Something on the terminal not behaving? Include the market, interval and the time you saw it.", link: `mailto:${SITE.contactEmail}`, label: SITE.contactEmail },
              { title: "Privacy requests", text: "Access, correction or deletion of your account data.", link: `mailto:${SITE.privacyEmail}`, label: SITE.privacyEmail },
            ].map((channel, index) => (
              <Reveal key={channel.title} delay={index * 0.06}>
                <div className="s-channel s-glass">
                  <h3>{channel.title}</h3>
                  <p>{channel.text}</p>
                  <a href={channel.link}>{channel.label}</a>
                </div>
              </Reveal>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
