import type { MetadataRoute } from "next";
import { SITE } from "./(site)/_components/site-config";

/**
 * Public pages are open to every crawler, including AI search and answer engines, so the brand
 * can be cited. The signed-in app, sign-in flow and API are private.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/terminal", "/research", "/login", "/api/"] }],
    sitemap: `${SITE.url}/sitemap.xml`,
  };
}
