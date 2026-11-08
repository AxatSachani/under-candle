import type { Metadata } from "next";
import "./globals.css";
import { BRAND, SITE } from "./(site)/_components/site-config";
import { ServiceWorker } from "./components/service-worker";
import { TooltipLayer } from "./components/tooltip-layer";

// The app itself (terminal, research, sign-in) stays out of search; the marketing site in
// app/(site) overrides this with its own indexable metadata.
export const metadata: Metadata = {
  metadataBase: new URL(SITE.url),
  title: { default: "Undercandle", template: "%s | Undercandle" },
  description: "Undercandle order-flow terminal: footprint charts, liquidity heatmap and order-flow signals for BTC perpetuals.",
  applicationName: "Undercandle",
  robots: { index: false, follow: false },
  // Installed on iPhone or iPad ("Add to Home Screen"), it opens full screen like an app.
  appleWebApp: { capable: true, title: "Undercandle", statusBarStyle: "black-translucent" },
  // Favicon set from /public, in the order RealFaviconGenerator recommends. The manifest link
  // comes from app/manifest.ts.
  icons: {
    icon: [
      { url: BRAND.favicon.png96, type: "image/png", sizes: "96x96" },
      { url: BRAND.favicon.svg, type: "image/svg+xml" },
    ],
    shortcut: BRAND.favicon.ico,
    apple: [{ url: BRAND.favicon.appleTouch, sizes: "180x180" }],
  },
};

export default function RootLayout({children}:{children:React.ReactNode}) {
  // suppressHydrationWarning: the homepage intro marks <html> before hydration (see preloader.tsx).
  return <html lang="en" suppressHydrationWarning><body>{children}<TooltipLayer /><ServiceWorker /></body></html>;
}
