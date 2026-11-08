import type { MetadataRoute } from "next";
import { BRAND, SITE } from "./(site)/_components/site-config";

/**
 * Makes Undercandle installable ("Install app" in Chrome, "Add to Home Screen" on iOS). The
 * installed app opens straight into the terminal in its own window, without browser bars.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: `${SITE.name}: order flow for BTC perpetuals`,
    short_name: SITE.name,
    description: SITE.description,
    start_url: "/terminal",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: BRAND.themeColor,
    theme_color: BRAND.themeColor,
    categories: ["finance", "business", "productivity"],
    // "maskable" icons fill the square and keep the symbol inside the safe zone, so Android can
    // crop them to any shape; "any" icons are the rounded tile.
    icons: [
      ...BRAND.manifest.maskable.map((icon) => ({ ...icon, type: "image/png", purpose: "maskable" as const })),
      ...BRAND.manifest.any.map((icon) => ({ ...icon, type: "image/png", purpose: "any" as const })),
      { src: BRAND.favicon.svg, sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
    shortcuts: [
      { name: "Terminal", url: "/terminal", icons: [{ src: BRAND.manifest.any[0].src, sizes: "192x192" }] },
      { name: "Research", url: "/research", icons: [{ src: BRAND.manifest.any[0].src, sizes: "192x192" }] },
    ],
  };
}
