"""Run from the repo root:  python src-tauri/windows/make_installer_images.py src-tauri/windows

Installer artwork for Equilibrium's NSIS installer, drawn from the logo's
own geometry (src-tauri/icons/source/equilibrium-logo.svg) so edges stay
crisp. Rendered 4x then downscaled for antialiasing. Output: 24-bit BMP, the
format NSIS needs."""
import sys
from PIL import Image, ImageDraw, ImageFont

OUT = sys.argv[1]
SS = 4  # supersampling factor

BG_DARK = (11, 13, 16)       # #0B0D10 app ground
PANEL = (20, 23, 28)         # #14171C cards
LOGO_BG = (36, 42, 51)       # #242A33
BLUE_LIGHT = (41, 163, 220)  # #29A3DC
BLUE_DARK = (0, 106, 162)    # #006AA2
INK = (244, 246, 248)        # #F4F6F8
INK_DIM = (155, 163, 175)    # #9BA3AF

# Logo geometry, SVG units (viewBox 0 0 691.04 691.04).
E_POLY = [(271.22, 458.95), (483.72, 458.95), (483.72, 522.84), (207.33, 522.84),
          (207.33, 168.21), (483.72, 168.21), (483.72, 232.1), (271.22, 232.1)]


def tab_polygon(steps=48):
    # M303.16 377.47 h146.93 c0-35.28 -28.6-63.89 -63.89-63.89 h-83.04 z
    p0 = (450.09, 377.47)
    c1 = (450.09, 342.19)
    c2 = (421.49, 313.58)
    p3 = (386.20, 313.58)
    pts = [(303.16, 377.47), p0]
    for i in range(1, steps + 1):
        t = i / steps
        mt = 1 - t
        x = mt**3 * p0[0] + 3 * mt * mt * t * c1[0] + 3 * mt * t * t * c2[0] + t**3 * p3[0]
        y = mt**3 * p0[1] + 3 * mt * mt * t * c1[1] + 3 * mt * t * t * c2[1] + t**3 * p3[1]
        pts.append((x, y))
    pts.append((303.16, 313.58))
    return pts


TAB_POLY = tab_polygon()


def draw_logo(draw, x, y, size, square=True, radius=0.0):
    """Logo with its top-left at (x, y), `size` px wide, in supersampled px."""
    k = size / 691.04
    if square:
        r = int(size * radius)
        draw.rounded_rectangle([x, y, x + size, y + size], radius=r, fill=LOGO_BG)
    pt = lambda p: (x + p[0] * k, y + p[1] * k)
    draw.polygon([pt(p) for p in E_POLY], fill=BLUE_DARK)
    draw.polygon([pt(p) for p in TAB_POLY], fill=BLUE_LIGHT)


def draw_mark(draw, x, y, height):
    """The E alone (no square), `height` px tall, top-left at (x, y)."""
    # The E spans y 168.21 → 522.84 and x 207.33 → 483.72 in SVG units.
    k = height / (522.84 - 168.21)
    ox, oy = 207.33, 168.21
    pt = lambda p: (x + (p[0] - ox) * k, y + (p[1] - oy) * k)
    draw.polygon([pt(p) for p in E_POLY], fill=BLUE_DARK)
    draw.polygon([pt(p) for p in TAB_POLY], fill=BLUE_LIGHT)
    return (483.72 - ox) * k  # width


def font(name, px):
    return ImageFont.truetype(f"C:/Windows/Fonts/{name}", px)


def finish(img, w, h, name):
    img = img.resize((w, h), Image.LANCZOS).convert("RGB")
    img.save(f"{OUT}/{name}.bmp", "BMP")
    img.save(f"{OUT}/{name}-preview.png", "PNG")


# ── Sidebar: welcome + finish pages, 164 x 314 ────────────────────────────
W, H = 164, 314
img = Image.new("RGB", (W * SS, H * SS), BG_DARK)
d = ImageDraw.Draw(img)
# Soft vertical fade from the card tone at the top to the app ground.
for yy in range(H * SS):
    t = yy / (H * SS)
    c = tuple(round(PANEL[i] + (BG_DARK[i] - PANEL[i]) * t) for i in range(3))
    d.line([(0, yy), (W * SS, yy)], fill=c)
logo = 96 * SS
draw_logo(d, (W * SS - logo) // 2, 78 * SS, logo, square=True, radius=0.18)
title = font("seguisb.ttf", 19 * SS)
tw = d.textlength("Equilibrium", font=title)
d.text(((W * SS - tw) / 2, 192 * SS), "Equilibrium", font=title, fill=INK)
# Accent rule under the name, in the logo's light blue.
d.rounded_rectangle([(W * SS) / 2 - 14 * SS, 224 * SS, (W * SS) / 2 + 14 * SS, 226 * SS], radius=SS, fill=BLUE_LIGHT)
sub = font("segoeui.ttf", 10 * SS)
for i, line in enumerate(["Your projects, terminals", "and time, in one place"]):
    lw = d.textlength(line, font=sub)
    d.text(((W * SS - lw) / 2, (238 + i * 14) * SS), line, font=sub, fill=INK_DIM)
finish(img, W, H, "installer-sidebar")

# ── Header: the band on the intermediate pages, 150 x 57 ──────────────────
# NSIS paints that band white, so the image stays on white too.
W, H = 150, 57
img = Image.new("RGB", (W * SS, H * SS), (255, 255, 255))
d = ImageDraw.Draw(img)
mark_h = 30 * SS
mw = draw_mark(d, 14 * SS, (H * SS - mark_h) / 2, mark_h)
name = font("seguisb.ttf", 15 * SS)
d.text((14 * SS + mw + 9 * SS, (H * SS) / 2), "Equilibrium", font=name, fill=LOGO_BG, anchor="lm")
finish(img, W, H, "installer-header")
print("ok")
