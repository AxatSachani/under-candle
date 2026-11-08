import type { Metadata } from "next";
import { BRAND, BUILDER, SITE } from "./site-config";

/**
 * Search metadata and structured data for the marketing site. `pageMetadata` gives every page a
 * canonical URL plus Open Graph and Twitter tags; the builders below produce its JSON-LD. The
 * graph uses stable @id references: the organisation, website and software entities are
 * described once (in the layout) and linked from each page.
 */

export const ids = {
  organization: `${SITE.url}/#organization`,
  website: `${SITE.url}/#website`,
  software: `${SITE.url}/#software`,
  builder: `${BUILDER.url}/#organization`,
};

export const absolute = (path: string) => `${SITE.url}${path === "/" ? "" : path}`;

export function pageMetadata({ title, description, path, keywords = [], absoluteTitle = false }: { title: string; description: string; path: string; keywords?: string[]; absoluteTitle?: boolean }): Metadata {
  const url = absolute(path);
  return {
    title: absoluteTitle ? { absolute: title } : title,
    description,
    keywords: [...keywords, ...SITE.keywords.slice(0, 6)],
    alternates: { canonical: url },
    openGraph: { type: "website", url, title, description, siteName: SITE.name, locale: "en_US", images: [SHARE_IMAGE] },
    twitter: { card: "summary_large_image", title, description, images: [SHARE_IMAGE] },
  };
}

/** app/opengraph-image.tsx, set explicitly: a page's own openGraph object would otherwise drop it. */
export const SHARE_IMAGE = { url: "/opengraph-image", width: 1200, height: 630, alt: "Undercandle: see what's under every candle" };

/** Renders a JSON-LD block. `<` is escaped so text can never close the script tag. */
export function JsonLd({ data }: { data: object }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }} />;
}

/** The entities every page refers to: who runs the site, the site itself, the product and its builder. */
export function siteGraph() {
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": ids.organization,
        name: SITE.name,
        url: SITE.url,
        logo: { "@type": "ImageObject", "@id": `${SITE.url}/#logo`, url: absolute(BRAND.markPng.url), contentUrl: absolute(BRAND.markPng.url), width: BRAND.markPng.width, height: BRAND.markPng.height, caption: SITE.name },
        image: { "@id": `${SITE.url}/#logo` },
        email: SITE.contactEmail,
        description: SITE.description,
        contactPoint: [{ "@type": "ContactPoint", contactType: "customer support", email: SITE.contactEmail, url: absolute("/contact"), availableLanguage: ["English"] }],
      },
      {
        "@type": "Organization",
        "@id": ids.builder,
        name: BUILDER.name,
        url: BUILDER.url,
      },
      {
        "@type": "WebSite",
        "@id": ids.website,
        url: SITE.url,
        name: SITE.name,
        description: SITE.description,
        inLanguage: "en",
        publisher: { "@id": ids.organization },
        creator: { "@id": ids.builder },
      },
      {
        "@type": "WebApplication",
        "@id": ids.software,
        name: SITE.name,
        url: SITE.url,
        description: SITE.description,
        applicationCategory: "FinanceApplication",
        applicationSubCategory: "Order flow and market depth analytics",
        operatingSystem: "Any (web browser)",
        browserRequirements: "Requires a modern browser with JavaScript and WebGL",
        isAccessibleForFree: true,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD", description: "Free while in beta", availability: "https://schema.org/InStock" },
        featureList: [
          "Footprint charts with bid and ask volume per price",
          "Liquidity heatmap with 1,000 order-book levels per side",
          "Seven liquidity map styles",
          "Absorption, exhaustion, trapped traders, liquidity sweep and delta divergence signals",
          "Market replay up to 300x speed",
          "Signal statistics and backtests",
          "Price and signal alerts",
        ],
        publisher: { "@id": ids.organization },
        creator: { "@id": ids.builder },
      },
    ],
  };
}

type Crumb = { name: string; path: string };

/** A page node plus its breadcrumb trail, linked to the site graph. */
export function pageGraph({ path, name, description, type = "WebPage", crumbs = [], extra = [] }: { path: string; name: string; description: string; type?: string; crumbs?: Crumb[]; extra?: object[] }) {
  const url = absolute(path);
  const trail = [{ name: "Home", path: "/" }, ...crumbs];
  const nodes: object[] = [
    {
      "@type": type,
      "@id": `${url}#webpage`,
      url,
      name,
      description,
      inLanguage: "en",
      isPartOf: { "@id": ids.website },
      about: { "@id": ids.software },
      dateModified: SITE.updatedIso,
      ...(trail.length > 1 ? { breadcrumb: { "@id": `${url}#breadcrumb` } } : {}),
    },
  ];
  if (trail.length > 1) {
    nodes.push({
      "@type": "BreadcrumbList",
      "@id": `${url}#breadcrumb`,
      itemListElement: trail.map((crumb, index) => ({ "@type": "ListItem", position: index + 1, name: crumb.name, item: absolute(crumb.path) })),
    });
  }
  return { "@context": "https://schema.org", "@graph": [...nodes, ...extra] };
}

/** FAQPage for questions that are shown on the page itself. */
export function faqNode(path: string, items: readonly { q: string; a: string }[]) {
  return {
    "@type": "FAQPage",
    "@id": `${absolute(path)}#faq`,
    mainEntity: items.map((item) => ({ "@type": "Question", name: item.q, acceptedAnswer: { "@type": "Answer", text: item.a } })),
  };
}
