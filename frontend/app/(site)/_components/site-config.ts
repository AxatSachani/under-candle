/**
 * Site-wide facts in one place. The footer, legal pages, metadata and structured data all
 * read from here. Replace the legal entity and jurisdiction before launch.
 */
const url = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://undercandle.com").replace(/\/$/, "");

export const SITE = {
  name: "Undercandle",
  url,
  domain: "undercandle.com",
  tagline: "See what's under every candle.",
  description:
    "Undercandle is an order-flow terminal for Bitcoin perpetual futures. Footprint charts, a seven-style liquidity heatmap and order-flow signals, built on every executed trade and 1,000 levels of order-book depth.",
  keywords: [
    "order flow trading",
    "footprint chart",
    "bitcoin footprint chart",
    "crypto order flow",
    "liquidity heatmap",
    "order book heatmap",
    "BTC liquidity map",
    "BTCUSDT perpetual",
    "volume profile",
    "delta divergence",
    "absorption trading",
    "liquidity sweep",
    "market depth chart",
    "tape reading",
    "crypto trading terminal",
  ],
  contactEmail: "hello@undercandle.com",
  privacyEmail: "privacy@undercandle.com",
  // TODO before launch: the legal entity that operates the service and its jurisdiction.
  legalEntity: "Undercandle (operator to be named before launch)",
  jurisdiction: "the jurisdiction named in the operator's registration",
  legalUpdated: "22 December 2026",
  updatedIso: "2026-11-08",
  launchedIso: "2026-11-05",
} as const;

/**
 * Brand files in /public: favicons at the root (RealFaviconGenerator layout), every logo version in
 * /brand. Metadata, the manifest, structured data and the share image read their paths from here.
 * How each version is made and used: design-system/undercandle/brand/README.md.
 */
export const BRAND = {
  /** Wordmark ("under" + lens c + "andle"). `dark` is for dark backgrounds. */
  logo: { dark: "/brand/undercandle-logo-dark.svg", light: "/brand/undercandle-logo.svg", aspect: 4.7586 },
  /** The lens c on its own, transparent. */
  symbol: "/brand/undercandle-symbol.svg",
  /** Square app icon PNG, used as the Organization logo in JSON-LD (Google wants a raster logo). */
  markPng: { url: "/brand/undercandle-mark-512.png", width: 512, height: 512 },
  /** Embedded in the generated share image (read from disk at build time). */
  ogLogo: "public/brand/undercandle-logo-dark-128.png",
  favicon: { svg: "/favicon.svg", ico: "/favicon.ico", png96: "/favicon-96x96.png", appleTouch: "/apple-touch-icon.png" },
  manifest: {
    any: [
      { src: "/brand/undercandle-mark-192.png", sizes: "192x192" },
      { src: "/brand/undercandle-mark-512.png", sizes: "512x512" },
    ],
    maskable: [
      { src: "/web-app-manifest-192x192.png", sizes: "192x192" },
      { src: "/web-app-manifest-512x512.png", sizes: "512x512" },
    ],
  },
  themeColor: "#03050a",
} as const;

/** The studio that designed and built the product (credited in the footer and in schema). */
export const BUILDER = {
  name: "MoonlightDevs",
  url: "https://moonlightdevs.com",
} as const;

export const NAV = [
  { href: "/features", label: "Features" },
  { href: "/#how-it-works", label: "How it works" },
  { href: "/pricing", label: "Pricing" },
  { href: "/glossary", label: "Glossary" },
  { href: "/contact", label: "Contact" },
] as const;

export const FOOTER_LINKS = [
  {
    title: "Product",
    links: [
      { href: "/features", label: "Features" },
      { href: "/features#liquidity-map", label: "Liquidity heatmap" },
      { href: "/#signals", label: "Order-flow signals" },
      { href: "/pricing", label: "Pricing" },
      { href: "/changelog", label: "Changelog" },
    ],
  },
  {
    title: "Learn",
    links: [
      { href: "/glossary", label: "Order flow glossary" },
      { href: "/glossary#footprint-chart", label: "What is a footprint chart" },
      { href: "/glossary#absorption", label: "Absorption" },
      { href: "/glossary#liquidity-sweep", label: "Liquidity sweep" },
      { href: "/about", label: "About Undercandle" },
    ],
  },
  {
    title: "Company",
    links: [
      { href: "/contact", label: "Contact" },
      { href: "/contact?topic=press", label: "Press" },
      { href: "/legal", label: "Legal" },
      { href: "/legal/privacy", label: "Privacy policy" },
      { href: "/legal/risk", label: "Risk disclosure" },
    ],
  },
] as const;
