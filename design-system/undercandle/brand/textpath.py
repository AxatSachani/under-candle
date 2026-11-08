"""Turns a string into SVG path data with Inter Tight outlines (so SVGs need no installed font)."""
import os
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

HERE = os.path.dirname(os.path.abspath(__file__))
_fonts = {}


def font(weight):
    if weight not in _fonts:
        _fonts[weight] = TTFont(os.path.join(HERE, "fonts", f"InterTight-{weight}.ttf"))
    return _fonts[weight]


def text_path(text, weight, size, x, baseline, tracking=0.0):
    """Returns (path_d, advance_width). tracking is in em."""
    f = font(weight)
    upm = f["head"].unitsPerEm
    scale = size / upm
    cmap = f.getBestCmap()
    glyphs = f.getGlyphSet()
    hmtx = f["hmtx"]
    pen = SVGPathPen(glyphs, ntos=lambda v: f"{v:.2f}".rstrip("0").rstrip("."))
    cursor = 0.0
    for index, char in enumerate(text):
        name = cmap[ord(char)]
        glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x + cursor, baseline)))
        cursor += hmtx[name][0] * scale
        if index < len(text) - 1:
            cursor += tracking * size
    return pen.getCommands(), cursor
