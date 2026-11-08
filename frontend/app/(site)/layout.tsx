import type { Metadata, Viewport } from "next";
import { Inter, Inter_Tight, JetBrains_Mono } from "next/font/google";
import type { ReactNode } from "react";
import { Crosshair } from "./_components/crosshair";
import { Footer } from "./_components/footer";
import { Navbar } from "./_components/navbar";
import { JsonLd, SHARE_IMAGE, siteGraph } from "./_components/seo";
import { LITE_SCRIPT } from "./_components/lite";
import { BUILDER, SITE } from "./_components/site-config";
import "./site.css";

const body = Inter({ subsets: ["latin"], variable: "--font-body", display: "swap" });
const display = Inter_Tight({ subsets: ["latin"], variable: "--font-display", weight: ["500", "600", "700"], display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono", display: "swap" });

export const metadata: Metadata = {
  metadataBase: new URL(SITE.url),
  title: { default: "Undercandle: footprint charts and liquidity heatmaps for BTC", template: `%s | ${SITE.name}` },
  description: SITE.description,
  applicationName: SITE.name,
  keywords: [...SITE.keywords],
  authors: [{ name: BUILDER.name, url: BUILDER.url }],
  creator: BUILDER.name,
  publisher: SITE.name,
  category: "finance",
  alternates: { canonical: SITE.url },
  robots: { index: true, follow: true, googleBot: { index: true, follow: true, "max-image-preview": "large", "max-snippet": -1, "max-video-preview": -1 } },
  openGraph: { type: "website", siteName: SITE.name, url: SITE.url, locale: "en_US", title: "Undercandle: footprint charts and liquidity heatmaps for BTC", description: SITE.description, images: [SHARE_IMAGE] },
  twitter: { card: "summary_large_image", title: "Undercandle: footprint charts and liquidity heatmaps for BTC", description: SITE.description, images: [SHARE_IMAGE] },
  formatDetection: { telephone: false, address: false, email: false },
};

export const viewport: Viewport = { themeColor: "#03050a", colorScheme: "dark" };

export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className={`s-root ${body.variable} ${display.variable} ${mono.variable}`}>
      <script dangerouslySetInnerHTML={{ __html: LITE_SCRIPT }} />
      <JsonLd data={siteGraph()} />
      <a href="#main" className="s-skip">Skip to content</a>
      <div className="s-backdrop" aria-hidden="true">
        <div className="s-aurora a1" />
        <div className="s-aurora a2" />
        <div className="s-aurora a3" />
        <div className="s-grid" />
        <div className="s-noise" />
      </div>
      <Navbar />
      <Crosshair />
      <main id="main">{children}</main>
      <Footer />
    </div>
  );
}
