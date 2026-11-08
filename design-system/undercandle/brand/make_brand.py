"""Builds the Undercandle brand set into frontend/public.

Usage: python make_brand.py ../../../frontend/public  (see README.md for setup).

Layout follows RealFaviconGenerator (favicon.ico, favicon.svg, favicon-96x96.png,
apple-touch-icon.png, web-app-manifest-*.png) plus /brand with every logo version.
"""
import io
import json
import os
import subprocess
import sys

from PIL import Image

from lens import lens_c_wordmark, lens_icon

PUBLIC = sys.argv[1]
BRAND = os.path.join(PUBLIC, "brand")
os.makedirs(BRAND, exist_ok=True)

TILE = "#070b13"
TILE_EDGE = "#24324a"

THEMES = {
    "dark": {"name": "dark", "text": "#eef3fa", "muted": "#9aa8bc", "mono": None},
    "light": {"name": "light", "text": "#0b111c", "muted": "#55627a", "mono": None},
    "mono-white": {"name": "mono", "text": "#ffffff", "muted": "#ffffff", "mono": "#ffffff"},
    "mono": {"name": "mono", "text": "#0b111c", "muted": "#0b111c", "mono": "#0b111c"},
}

# The lens symbol is drawn on a 64 grid; its visual box is x 9.5..60.5, y 6.5..55.6.
SYMBOL_BOX = (9.5, 6.5, 51.0, 49.1)


def symbol_group(theme, size, inset):
    """The symbol fitted into a size x size square with `inset` margin on every side."""
    bx, by, bw, bh = SYMBOL_BOX
    scale = (size - 2 * inset) / max(bw, bh)
    tx = (size - bw * scale) / 2 - bx * scale
    ty = (size - bh * scale) / 2 - by * scale
    return f'<g transform="translate({tx:.3f} {ty:.3f}) scale({scale:.4f})">{lens_icon(theme)}</g>'


def svg(width, height, body, title):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width:g} {height:g}" width="{width:g}" height="{height:g}" role="img" aria-label="{title}">'
        f"<title>{title}</title>{body}</svg>\n"
    )


def write(path, content):
    with open(path, "w") as handle:
        handle.write(content)


def png(svg_text, width, path, height=None):
    args = ["rsvg-convert", "-w", str(width)] + (["-h", str(height)] if height else [])
    data = subprocess.run(args, input=svg_text.encode(), capture_output=True, check=True).stdout
    with open(path, "wb") as handle:
        handle.write(data)
    return data


# ---- app icon (rounded tile), maskable and full-bleed versions ---------------------------------

def tile_icon(rounded=True, inset=10):
    bg = (
        f'<rect width="64" height="64" rx="14" fill="{TILE}"/><rect x="0.75" y="0.75" width="62.5" height="62.5" rx="13.3" fill="none" stroke="{TILE_EDGE}" stroke-width="1.5"/>'
        if rounded
        else f'<rect width="64" height="64" fill="{TILE}"/>'
    )
    return svg(64, 64, bg + symbol_group(THEMES["dark"], 64, inset), "Undercandle")


mark = tile_icon()
# maskable: full bleed, symbol inside the central 80% circle Android may crop to
maskable = tile_icon(rounded=False, inset=15)
# iOS rounds the corners itself and shows transparency as black, so a full square
apple = tile_icon(rounded=False, inset=11)

write(os.path.join(BRAND, "undercandle-mark.svg"), mark)
write(os.path.join(BRAND, "undercandle-mark-maskable.svg"), maskable)
for size in (16, 32, 48, 64, 96, 128, 192, 256, 512, 1024):
    png(mark, size, os.path.join(BRAND, f"undercandle-mark-{size}.png"))

# ---- favicons at the root ----------------------------------------------------------------------

write(os.path.join(PUBLIC, "favicon.svg"), mark)
png(mark, 96, os.path.join(PUBLIC, "favicon-96x96.png"))
png(apple, 180, os.path.join(PUBLIC, "apple-touch-icon.png"))
png(maskable, 192, os.path.join(PUBLIC, "web-app-manifest-192x192.png"))
png(maskable, 512, os.path.join(PUBLIC, "web-app-manifest-512x512.png"))
frames = [Image.open(io.BytesIO(subprocess.run(["rsvg-convert", "-w", str(s)], input=mark.encode(), capture_output=True, check=True).stdout)).convert("RGBA") for s in (48, 32, 16)]
frames[0].save(os.path.join(PUBLIC, "favicon.ico"), format="ICO", sizes=[(16, 16), (32, 32), (48, 48)], append_images=frames[1:])

# ---- symbol: the lens c alone, transparent -------------------------------------------------------

for key, filename in (("dark", "undercandle-symbol.svg"), ("light", "undercandle-symbol-light.svg"), ("mono-white", "undercandle-symbol-mono-white.svg"), ("mono", "undercandle-symbol-mono.svg")):
    write(os.path.join(BRAND, filename), svg(64, 64, symbol_group(THEMES[key], 64, 2), "Undercandle"))
symbol_dark = open(os.path.join(BRAND, "undercandle-symbol.svg")).read()
for size in (32, 64, 128, 256, 512):
    png(symbol_dark, size, os.path.join(BRAND, f"undercandle-symbol-{size}.png"))

# ---- logo: the wordmark (the lens is its c) --------------------------------------------------------

PAD = 3
logo_svgs = {}
for key, filename in (("dark", "undercandle-logo-dark.svg"), ("light", "undercandle-logo.svg"), ("mono-white", "undercandle-logo-mono-white.svg"), ("mono", "undercandle-logo-mono.svg")):
    body, width, height = lens_c_wordmark(THEMES[key])
    w, h = round(width + 2 * PAD), round(height + 2 * PAD)
    logo_svgs[key] = svg(w, h, f'<g transform="translate({PAD} {PAD})">{body}</g>', "Undercandle")
    write(os.path.join(BRAND, filename), logo_svgs[key])
logo_w, logo_h = w, h
for height in (64, 128, 256):
    width = round(height * logo_w / logo_h)
    png(logo_svgs["dark"], width, os.path.join(BRAND, f"undercandle-logo-dark-{height}.png"), height)
    png(logo_svgs["light"], width, os.path.join(BRAND, f"undercandle-logo-{height}.png"), height)

# ---- stacked: symbol above the wordmark, and the square version for avatars ---------------------


def stacked_body(key, symbol_size=150):
    body, width, height = lens_c_wordmark(THEMES[key])
    total_w = max(width, symbol_size) + 2 * PAD
    sym_x = (total_w - symbol_size) / 2
    text_x = (total_w - width) / 2
    gap = 12
    total_h = symbol_size + gap + height + 2 * PAD
    content = (
        f'<g transform="translate({sym_x:.2f} {PAD})"><svg width="{symbol_size}" height="{symbol_size}" viewBox="0 0 64 64">{symbol_group(THEMES[key], 64, 2)}</svg></g>'
        f'<g transform="translate({text_x:.2f} {PAD + symbol_size + gap})">{body}</g>'
    )
    return content, total_w, total_h


for key, filename in (("dark", "undercandle-logo-stacked-dark.svg"), ("light", "undercandle-logo-stacked.svg")):
    content, total_w, total_h = stacked_body(key)
    text = svg(round(total_w), round(total_h), content, "Undercandle")
    write(os.path.join(BRAND, filename), text)
    png(text, 560, os.path.join(BRAND, filename.replace(".svg", "-560.png")))

content, total_w, total_h = stacked_body("dark")
side = 512
scale = 0.78 * side / max(total_w, total_h)
square = svg(
    side,
    side,
    f'<rect width="{side}" height="{side}" fill="{TILE}"/>'
    f'<g transform="translate({(side - total_w * scale) / 2:.2f} {(side - total_h * scale) / 2:.2f}) scale({scale:.4f})">{content}</g>',
    "Undercandle",
)
write(os.path.join(BRAND, "undercandle-logo-square.svg"), square)
for size in (120, 256, 512):
    png(square, size, os.path.join(BRAND, f"undercandle-logo-square-{size}.png"))

print(json.dumps({"logo_aspect": round(logo_w / logo_h, 4), "logo_w": logo_w, "logo_h": logo_h}))
