---
name: undercandle-seo
description: SEO and copy rules for the Undercandle website (frontend/app/(site)). Use when adding or editing any public page, page copy, metadata, structured data, sitemap entries or footer links, and before shipping website changes. Covers the metadata pattern, the JSON-LD graph, breadcrumbs, crawl rules and the human-copy rules that tests/site-copy.test.ts enforces.
---

# Undercandle website: SEO and copy

The marketing site lives in `frontend/app/(site)`. The signed-in app (`/terminal`, `/research`, `/login`) is private and must stay out of search. This skill is the house standard; the third-party skills in `.claude/skills` (seo-technical, seo-schema, seo-sitemap, seo-page, seo-content, seo-geo, seo-audit, schema-markup, copy-editing) are the reference for anything not covered here. When they disagree with this file, this file wins for this project.

## Design system

Visual decisions (colour, type scale, spacing, motion, components) live in `design-system/undercandle/MASTER.md`, generated with the ui-ux-pro-max skill and reconciled by hand. Read it before building or restyling a page. Animation uses the `motion` package (`import ... from "motion/react"`); actions use `ActionLink` (rolling label) and statements use `ScrollWordReveal`, both adapted from Motion's free examples.

## Logo, favicons and share image

The logo is Lens C (the c of candle drawn as a lens with a footprint inside). Every file and its use is listed in `design-system/undercandle/brand/README.md`; paths come from `BRAND` in `site-config.ts`. Never point metadata, the manifest or JSON-LD at a hard-coded icon path. The Organization logo must stay a raster PNG with width and height (Google ignores SVG logos). After changing any icon, run RealFaviconGenerator's checker: it must report no errors or warnings for desktop, touch icon and manifest.

## Facts that never change per page

- Brand: **Undercandle**. Domain: `undercandle.com`. Base URL comes from `NEXT_PUBLIC_SITE_URL` (default `https://undercandle.com`); never hard-code it. Read it from `SITE.url` in `_components/site-config.ts`.
- Tagline: "See what's under every candle."
- Built by **MoonlightDevs** (`https://moonlightdevs.com`). The footer link is a plain followed link (no `nofollow`, no `sponsored`). It is the `creator` of the WebSite and WebApplication nodes and is listed in `authors`.
- Product facts used in copy must be true of the running system: 1,000 order-book levels a side, snapshots every 2 seconds, seven liquidity map styles, five signals, replay up to 300×, BTCUSDT perpetual on Binance USD-M. Do not invent numbers, customers, reviews or awards.

## Every public page

1. Export metadata with `pageMetadata({ title, description, path, keywords })` from `_components/seo.tsx`. It sets the canonical URL, Open Graph and Twitter tags. The layout template appends ` | Undercandle`; pass `absoluteTitle: true` only for the homepage.
   - Title: 70 characters or fewer, primary keyword first, written for a person.
   - Description: 60 to 170 characters, says what the page gives the reader.
2. Render `<JsonLd data={pageGraph({ path, name, description, type, crumbs, extra })} />`. `type` is `WebPage`, `AboutPage`, `ContactPage` or `CollectionPage`. Pass `extra` for page-specific nodes (FAQPage via `faqNode`, DefinedTermSet on the glossary).
3. Pass the same `crumbs` to `PageHero` so the visible breadcrumb trail matches the BreadcrumbList.
4. Add the path to `app/sitemap.ts` with an honest `changeFrequency` and priority.
5. One `<h1>` per page (PageHero renders it). Section headings are `<h2>`, cards inside sections `<h3>`.
6. Link the page from the nav or footer so it is within three clicks of the homepage.

Site-wide entities (Organization, MoonlightDevs Organization, WebSite, WebApplication) are emitted once by the layout through `siteGraph()`; pages reference them by `@id`. Keep JSON-LD server-rendered.

## Structured data notes (checked against seo-schema, Oct 2026)

- FAQPage no longer produces Google rich results (retired May 2026). We keep it on the homepage and pricing page because the questions are visible on those pages and AI answer engines still read it. Never mark up questions that are not shown on the page.
- Do not add HowTo, SpecialAnnouncement or Review/AggregateRating markup. There are no real reviews to mark up.
- Use `WebApplication` for the product, with `offers.price` "0" while the beta is free. Update it the day pricing changes.

## Crawling

- `app/robots.ts` allows every crawler on public pages, including AI search and answer engines, and disallows `/terminal`, `/research`, `/login` and `/api/`.
- The root layout sets `noindex` for the app; the `(site)` layout overrides it with `index, follow`. A new app route needs nothing extra. A new public route must live under `(site)`.
- Do not add `llms.txt` expecting ranking benefit; Google has said it is not used (see seo-geo).

## Copy rules (enforced by `frontend/tests/site-copy.test.ts`)

Readers and search engines both discount text that reads as machine-written. The test fails on:

- Em dashes (—), spaced en dashes ( – ) and the ellipsis character (…). Use a full stop, a colon, parentheses or a plain comma instead.
- A comma before "and" or "or" (no serial comma, and no comma-and joining two clauses). Split into two sentences instead.
- Stock phrases: delve, seamless, robust, cutting-edge, game-changer, unlock, empower, elevate, effortless, comprehensive, landscape, "in today's", "whether you're", "not only", "more than just" and the rest of `BANNED` in the test. "Leveraged" is allowed: it is the correct financial term.

Beyond what the test can see, write like a trader explaining the tool to another trader:

- Lead with the concrete thing: a number, a price, a rule. "2.5× the average row volume" beats "powerful detection".
- Mix sentence lengths. A short sentence after a long one reads as a person talking.
- No rule of three by habit, no "X, not Y" slogans on every line, no rhetorical questions stacked in a row.
- Name things the way the terminal names them (footprint, POC, delta, wall, sweep, absorption).
- Never claim results, accuracy or profitability. Analytics only; link the risk disclosure where signals are discussed.

## Before shipping

```bash
cd frontend
npm test            # includes the copy and SEO guards
npx tsc --noEmit
npm run build
curl -s localhost:3000/robots.txt; curl -s localhost:3000/sitemap.xml | head
```

Spot-check one page's HTML for a single canonical, the og:image, and JSON-LD that parses (`JSON.parse` each `application/ld+json` block).
