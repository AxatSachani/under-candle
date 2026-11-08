# Undercandle brand

The logo is **Lens C**: the "c" of candle is drawn as an open lens with a footprint inside it (bid cells cyan, ask cells green and red, the point of control boxed in gold). The lens handle runs down into the gold line under "andle". "under" is set in Inter Tight 500, "andle" in Inter Tight 700, both converted to outlines.

The symbol (the lens c on its own) is the favicon, app icon and avatar. The wordmark is the logo everywhere there is room for it.

## Files in `frontend/public`

Favicons sit at the root in the RealFaviconGenerator layout. Everything else is in `/brand`.

| File | Use |
|---|---|
| `favicon.ico` (16, 32, 48) | Legacy browsers, `<link rel="shortcut icon">` |
| `favicon.svg` | Modern browsers (app tile, 64 grid) |
| `favicon-96x96.png` | PNG favicon |
| `apple-touch-icon.png` (180) | iOS home screen. Full square: iOS rounds the corners |
| `web-app-manifest-192x192.png`, `-512x512.png` | Manifest, `purpose: maskable`. Full bleed, symbol inside the safe zone |
| `brand/undercandle-mark.svg`, `-{16…1024}.png` | App tile (rounded). Manifest `purpose: any`, Organization logo in JSON-LD (512) |
| `brand/undercandle-mark-maskable.svg` | Source of the maskable PNGs |
| `brand/undercandle-symbol.svg`, `-{32…512}.png` | Lens c alone, transparent, for dark backgrounds |
| `brand/undercandle-symbol-light.svg` | Lens c for light backgrounds |
| `brand/undercandle-symbol-mono-white.svg`, `-mono.svg` | One colour (white, near black). Lens interior is a knockout |
| `brand/undercandle-logo-dark.svg`, `-dark-{64,128,256}.png` | Wordmark for dark backgrounds (the site, the share image) |
| `brand/undercandle-logo.svg`, `-{64,128,256}.png` | Wordmark for light backgrounds |
| `brand/undercandle-logo-mono-white.svg`, `-mono.svg` | Wordmark in one colour |
| `brand/undercandle-logo-stacked-dark.svg`, `-stacked.svg` (+ 560 PNG) | Symbol above the wordmark |
| `brand/undercandle-logo-square.svg`, `-{120,256,512}.png` | Stacked logo on the dark tile: social avatars, press kits |

PNG sizes in a name are the height for logos and the side for square files.

## Where the site uses them

All paths live in `BRAND` in `frontend/app/(site)/_components/site-config.ts`.

- `app/layout.tsx`: favicon, PNG favicon, ICO and apple-touch-icon links (RealFaviconGenerator order), `apple-mobile-web-app-title`.
- `app/manifest.ts`: maskable and any icons, theme and background colour.
- `_components/seo.tsx`: Organization `logo` (512 PNG with width and height; Google does not accept SVG logos).
- `app/opengraph-image.tsx` (and `twitter-image.tsx`, which re-exports it): wordmark PNG plus the lens drawn over candles.
- `_components/logo.tsx`: `Logo` (wordmark image, symbol alone below 560 px) and `LogoMark` (inline symbol, used on sign-in and the offline page).
- `public/sw.js`: precaches `/favicon.svg` for the offline page.

## Rules

- Keep clear space of at least the lens diameter around the wordmark.
- Smallest wordmark: 20 px tall. Below that use the symbol.
- Use `-dark` files on dark backgrounds and the plain files on light ones. Never put the dark wordmark on white.
- Use the one-colour files for single-colour print, engraving or watermarks only.
- Do not recolour, rotate, stretch or add effects. Do not separate the handle from the lens.
- Colours: cyan `#3ad6ff`, gold `#f5c542`, buy green `#16c784`, sell red `#ef4458`, tile `#070b13`. On light backgrounds cyan becomes `#0f9fd6` and gold `#e0a800`.

## Regenerating

Requires Python 3 with `fonttools`, `brotli` and `pillow`, plus `rsvg-convert` (librsvg).

```bash
cd design-system/undercandle/brand
./fetch_fonts.sh                       # Inter Tight 500 and 700 into ./fonts (git-ignored)
python make_brand.py ../../../frontend/public
```

The script prints the wordmark aspect ratio; update `BRAND.logo.aspect` if the drawing changes. Then check every favicon with RealFaviconGenerator's checker (the web version at realfavicongenerator.net/favicon-checker once the site is public, or its npm package `@realfavicongenerator/check-favicon` against a local build).
