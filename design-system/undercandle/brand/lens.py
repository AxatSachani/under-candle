"""The Undercandle logo ("Lens C"): the c of candle drawn as a lens with the footprint inside it."""
import math

from textpath import font, text_path

CYAN = "#3ad6ff"
GOLD = "#f5c542"
GREEN = "#16c784"
RED = "#ef4458"
# darker steps so the colours hold contrast on white
LIGHT_SWAP = {CYAN: "#0f9fd6", GOLD: "#e0a800"}


def colour(t, base):
    if t["mono"]:
        return t["mono"]
    if t["name"] == "light":
        return LIGHT_SWAP.get(base, base)
    return base


def hole(t):
    """Fill behind the footprint inside the lens. One-colour versions leave it open (a knockout)."""
    return {"dark": "#070b13", "light": "#ffffff", "mono": "none"}[t["name"]]


def x_height(size, weight=700):
    f = font(weight)
    return f["OS/2"].sxHeight * size / f["head"].unitsPerEm


def point(cx, cy, r, degrees):
    a = math.radians(degrees)
    return cx + r * math.cos(a), cy + r * math.sin(a)


def footprint_cells(t, cx, cy, r):
    """Footprint inside a lens of inner radius r: bid cells left, ask cells right, POC outlined gold."""
    rows = [(0.42, 0.55, GREEN), (0.62, 0.78, GREEN), (0.55, 0.40, RED)]
    h = r * 0.34
    step = r * 0.5
    gap = r * 0.08
    out = []
    for index, (bid, ask, hue) in enumerate(rows):
        y = cy - step + index * step - h / 2
        bw, aw = r * bid, r * ask
        out.append(f'<rect x="{cx - gap - bw:.2f}" y="{y:.2f}" width="{bw:.2f}" height="{h:.2f}" rx="{h * 0.3:.2f}" fill="{colour(t, CYAN)}"/>')
        out.append(f'<rect x="{cx + gap:.2f}" y="{y:.2f}" width="{aw:.2f}" height="{h:.2f}" rx="{h * 0.3:.2f}" fill="{colour(t, hue)}"/>')
    y = cy - h / 2 - h * 0.28
    w = r * (0.62 + 0.78) + gap * 2 + h * 0.56
    out.append(f'<rect x="{cx - gap - r * 0.62 - h * 0.28:.2f}" y="{y:.2f}" width="{w:.2f}" height="{h * 1.56:.2f}" rx="{h * 0.45:.2f}" fill="none" stroke="{colour(t, GOLD)}" stroke-width="{max(1.0, r * 0.07):.2f}"/>')
    return "".join(out)


def lens_c(t, cx, cy, r, sw, line_y, line_end, gap=(-52, 14)):
    """A 'c' drawn as an open lens with footprint inside; its handle runs down into the gold line."""
    a_start, a_end = gap[1], gap[0] + 360
    x1, y1 = point(cx, cy, r, a_start)
    x2, y2 = point(cx, cy, r, a_end)
    ring = f'<path d="M{x1:.2f} {y1:.2f}A{r:.2f} {r:.2f} 0 1 1 {x2:.2f} {y2:.2f}" fill="none" stroke="{colour(t, CYAN)}" stroke-width="{sw:.2f}" stroke-linecap="round"/>'
    inner = r - sw / 2
    disc = f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{inner:.2f}" fill="{hole(t)}"/>'
    hx, hy = point(cx, cy, r + sw * 0.35, 45)
    if line_end is None:  # a plain diagonal handle of length line_y
        tail = f"L{hx + line_y:.2f} {hy + line_y:.2f}"
    else:
        tail = f"L{hx + line_y - hy:.2f} {line_y:.2f}H{line_end:.2f}"
    handle = f'<path d="M{hx:.2f} {hy:.2f}{tail}" fill="none" stroke="{colour(t, GOLD)}" stroke-width="{sw * 0.62:.2f}" stroke-linecap="round" stroke-linejoin="round"/>'
    return disc + footprint_cells(t, cx, cy, inner * 0.9) + ring + handle


# ---- wordmark and symbol -------------------------------------------------------

def lens_c_wordmark(t, size=48):
    d1, w1 = text_path("under", 500, size, 0, 0, -0.03)
    d2, w2 = text_path("andle", 700, size, 0, 0, -0.03)
    xh = x_height(size)
    base = size * 0.8
    sw = size * 0.105
    r = (xh + size * 0.1) / 2 - sw / 2
    cx = w1 + size * 0.02 + r + sw / 2
    cy = base - xh / 2
    x_andle = cx + r + sw / 2 + size * 0.05
    end = x_andle + w2
    line_y = base + size * 0.2
    body = (
        f'\n  <path transform="translate(0 {base:.2f})" d="{d1}" fill="{t["muted"]}"/>'
        f'\n  <path transform="translate({x_andle:.2f} {base:.2f})" d="{d2}" fill="{t["text"]}"/>'
        f"\n  {lens_c(t, cx, cy, r, sw, line_y, end - 1)}"
    )
    return body, end + 2, line_y + sw * 0.4 + 2


def lens_icon(t):
    """The symbol: the lens c on its own, handle turning into the gold line (64 x 64 grid)."""
    return "\n  " + lens_c(t, 30, 27, 17, 7, 53, 58)
