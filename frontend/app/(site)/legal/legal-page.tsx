import type { ReactNode } from "react";
import { ReadingProgress } from "../_components/fx/reading-progress";
import { PageHero } from "../_components/page-hero";
import { JsonLd, pageGraph } from "../_components/seo";
import { SITE } from "../_components/site-config";
import { LegalToc } from "./legal-toc";

export const PAGES = [
  { href: "/legal/terms", label: "Terms of service" },
  { href: "/legal/privacy", label: "Privacy policy" },
  { href: "/legal/risk", label: "Risk disclosure" },
  { href: "/legal/cookies", label: "Cookie policy" },
];

/** Shared frame for the legal pages: reading progress, side navigation with sections, readable prose. */
export function LegalPage({ path, title, intro, children }: { path: string; title: string; intro: string; children: ReactNode }) {
  return (
    <>
      <JsonLd data={pageGraph({ path, name: title, description: intro, crumbs: [{ name: "Legal", path: "/legal" }, { name: title, path }] })} />
      <ReadingProgress />
      <PageHero kicker="Legal" crumbs={[{ name: "Legal", path: "/legal" }, { name: title, path }]} title={title}>{intro}</PageHero>
      <div className="s-container s-legal">
        <aside className="s-legal-side">
          <nav className="s-legal-nav s-glass" aria-label="Legal pages">
            {PAGES.map((page) => (
              <a key={page.href} href={page.href} aria-current={page.href === path ? "page" : undefined}>{page.label}</a>
            ))}
          </nav>
          <LegalToc />
        </aside>
        <article className="s-prose s-glass">
          <p className="s-updated">Last updated {SITE.legalUpdated}</p>
          {children}
          <p className="s-callout">
            This document is provided as a working draft for the beta and is not legal advice. Before public launch it should be reviewed by qualified counsel, with the operator&apos;s legal name and contact details filled in.
          </p>
        </article>
      </div>
    </>
  );
}
