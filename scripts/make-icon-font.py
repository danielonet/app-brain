#!/usr/bin/env python3
"""Builds the status bar icon font (media/brain.woff) from the glyph drawn in an SVG file.

VS Code's status bar can only show icon-font glyphs, not SVG files, so the brain is shipped as a one-glyph font and contributed
as the icon "brain-logo" (package.json, contributes.icons). The glyph is the sidebar icon itself: the SVG is read for its one
<path>, which may use only absolute M, L, C and Z commands, in a 24 x 24 box. Run this again whenever media/brain.svg changes.
Needs: pip install fonttools

    python3 scripts/make-icon-font.py packages/brain-vscode/media/brain.svg packages/brain-vscode/media/brain.woff
"""
import re, sys
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.t2CharStringPen import T2CharStringPen

UPM = 1000
CODEPOINT = 0xE900          # the private-use character package.json maps "brain-logo" to
BOX = 24.0

def parse(d):
    """Contours as lists of segments: ('L', p0, p1) or ('C', p0, c1, c2, p1)."""
    toks = re.findall(r"[MLCZ]|-?\d*\.?\d+(?:e-?\d+)?", d)
    out, cur, pos, i = [], None, None, 0
    pt = lambda k: (float(toks[k]), float(toks[k + 1]))
    while i < len(toks):
        t = toks[i]
        if t == "M":
            cur, pos = [], pt(i + 1); start = pos; i += 3; out.append(cur)
        elif t == "L":
            p = pt(i + 1); cur.append(("L", pos, p)); pos = p; i += 3
        elif t == "C":
            c1, c2, p = pt(i + 1), pt(i + 3), pt(i + 5); cur.append(("C", pos, c1, c2, p)); pos = p; i += 7
        elif t == "Z":
            if pos != start: cur.append(("L", pos, start))
            i += 1
        else:
            raise SystemExit(f"unsupported path data near {t!r}: only absolute M, L, C and Z are read")
    return out

def flatten(contour, n=8):
    pts = []
    for seg in contour:
        if seg[0] == "L": pts.append(seg[1])
        else:
            p0, c1, c2, p1 = seg[1:]
            for k in range(n):
                t = k / n; u = 1 - t
                pts.append((u**3*p0[0] + 3*u*u*t*c1[0] + 3*u*t*t*c2[0] + t**3*p1[0], u**3*p0[1] + 3*u*u*t*c1[1] + 3*u*t*t*c2[1] + t**3*p1[1]))
    return pts

def area(pts):
    return sum(pts[i][0] * pts[(i + 1) % len(pts)][1] - pts[(i + 1) % len(pts)][0] * pts[i][1] for i in range(len(pts))) / 2

def inside(p, poly):
    x, y, c = p[0], p[1], False
    for i in range(len(poly)):
        a, b = poly[i], poly[(i + 1) % len(poly)]
        if (a[1] > y) != (b[1] > y) and x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]: c = not c
    return c

def reverse(contour):
    return [(("L", s[2], s[1]) if s[0] == "L" else ("C", s[4], s[3], s[2], s[1])) for s in reversed(contour)]

def main(svg, out):
    d = re.search(r'\sd="([^"]+)"', open(svg).read()).group(1)
    contours = parse(d)
    polys = [flatten(c) for c in contours]
    # The SVG is filled even-odd; a font is filled non-zero. Make that the same picture: a contour inside an odd number of others is a
    # hole and must wind the opposite way to its parent.
    fixed = []
    for i, c in enumerate(contours):
        depth = sum(1 for j, p in enumerate(polys) if j != i and inside(polys[i][0], p))
        clockwise = area(polys[i]) > 0                     # y points down in the SVG, so a positive area is clockwise on screen
        if clockwise == (depth % 2 == 0): c = reverse(c)   # solid parts wind one way, holes the other
        fixed.append(c)
    k = UPM / BOX
    shift = [0, 0]
    fx = lambda p: (round(p[0] * k) + shift[0], round((BOX - p[1]) * k) + shift[1])
    def draw(pen):
        for c in fixed:
            pen.moveTo(fx(c[0][1]))
            for s in c:
                if s[0] == "L": pen.lineTo(fx(s[2]))
                else: pen.curveTo(fx(s[2]), fx(s[3]), fx(s[4]))
            pen.closePath()
    bp = BoundsPen(None)
    draw(bp)
    shift[:] = [round((UPM - bp.bounds[0] - bp.bounds[2]) / 2), round((UPM - bp.bounds[1] - bp.bounds[3]) / 2)]   # centre the drawing in the em square
    pen = T2CharStringPen(UPM, None)
    draw(pen)
    glyph = pen.getCharString()
    bp = BoundsPen(None)
    draw(bp)
    xmin, ymin, xmax, ymax = bp.bounds
    notdef = T2CharStringPen(UPM, None); notdef.moveTo((100, 0)); notdef.lineTo((100, 700)); notdef.lineTo((500, 700)); notdef.lineTo((500, 0)); notdef.closePath()
    fb = FontBuilder(UPM, isTTF=False)
    fb.setupGlyphOrder([".notdef", "brain"])
    fb.setupCharacterMap({CODEPOINT: "brain"})
    fb.setupCFF("AppBrainIcons-Regular", {"FullName": "App Brain Icons"}, {".notdef": notdef.getCharString(), "brain": glyph}, {})
    fb.setupHorizontalMetrics({".notdef": (UPM, 100), "brain": (UPM, int(xmin))})
    # The glyph fills the whole em square (the status bar sets the line height to 1), so the font's ascent is the full em and its descent none.
    fb.setupHorizontalHeader(ascent=UPM, descent=0)
    fb.setupNameTable({"familyName": "App Brain Icons", "styleName": "Regular"})
    fb.setupOS2(version=4, sTypoAscender=UPM, sTypoDescender=0, sTypoLineGap=0, usWinAscent=UPM, usWinDescent=0, fsSelection=0x40 | 0x80)
    fb.setupPost()
    fb.font.flavor = "woff"
    fb.save(out)
    print(f"wrote {out}: {len(fixed)} contours, glyph box x {xmin:.0f}..{xmax:.0f}, y {ymin:.0f}..{ymax:.0f} of {UPM}")

if __name__ == "__main__":
    if len(sys.argv) != 3: raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2])
