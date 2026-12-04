"""Torq wordmark: the O drawn as a supercar wheel seen three-quarter on (tread, sidewall stripe blurred by speed, recessed
rim, drilled disc, caliper, forged twin spokes with motion ghosts) beside outlined letters, with speed streaks.

Usage: python logo.py <font dir> <out.json> ["A · Saira Expanded Bold Italic"]
The font dir holds Saira-Italic[wdth,wght].ttf, Archivo-Italic[wdth,wght].ttf and Michroma-Regular.ttf from
github.com/google/fonts (OFL). Needs fonttools, numpy and opencv-python. With a variant name it rewrites
components/logo.tsx, the static logo SVGs and the favicon, app/icon.svg."""
import json, math, re, sys
import cv2
import numpy as np
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
from fontTools.pens.basePen import BasePen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.boundsPen import BoundsPen

FD = sys.argv[1]
OUT = sys.argv[2]
BASE = 66
CAP = 50  # cap height in viewBox units


class Poly(BasePen):
    def __init__(self, gs):
        super().__init__(gs)
        self.polys, self.cur = [], []

    def _moveTo(self, p):
        self.cur = [p]

    def _lineTo(self, p):
        self.cur.append(p)

    def _curveToOne(self, p1, p2, p3):
        p0 = self.cur[-1]
        for i in range(1, 13):
            t = i / 12
            mt = 1 - t
            self.cur.append(tuple(mt**3 * a + 3 * mt * mt * t * b + 3 * mt * t * t * c + t**3 * d for a, b, c, d in zip(p0, p1, p2, p3)))

    def _qCurveToOne(self, p1, p2):
        p0 = self.cur[-1]
        for i in range(1, 9):
            t = i / 8
            mt = 1 - t
            self.cur.append(tuple(mt * mt * a + 2 * mt * t * b + t * t * c for a, b, c in zip(p0, p1, p2)))

    def _closePath(self):
        if self.cur:
            self.polys.append(self.cur)
        self.cur = []

    _endPath = _closePath


def load(name, axes=None):
    f = TTFont(f'{FD}/{name}')
    if axes:
        f = instancer.instantiateVariableFont(f, axes)
    return f


def P(pts, n=2):
    return 'M' + 'L'.join(f'{x:.{n}f} {y:.{n}f}' for x, y in pts) + 'Z'


def ellipse_pts(r, z, n=56, a0=0.0, a1=360.0):
    return [(r * math.cos(math.radians(a)), r * math.sin(math.radians(a)), z) for a in np.linspace(a0, a1, n)]


class Wheel:
    """3D wheel in local units (tyre radius 1), projected three-quarter on and slanted with the type."""

    def __init__(self, cx, cy, s, base, slant, theta=34.0, width=0.62):
        self.cx, self.cy, self.s, self.base, self.t = cx, cy, s, base, slant
        self.th = math.radians(theta)
        self.W = width

    def proj(self, u, v, z):
        px = u * math.cos(self.th) - z * math.sin(self.th)
        X = self.cx + self.s * px
        Y = self.cy + self.s * v
        return (X + self.t * (self.base - Y), Y)

    def matrix(self, z):
        """SVG matrix taking face-plane coords (u, v) at depth z to the page."""
        a = self.s * math.cos(self.th)
        c = -self.s * self.t
        e = self.cx - self.s * math.sin(self.th) * z + self.t * (self.base - self.cy)
        return f'matrix({a:.4f} 0 {c:.4f} {self.s:.4f} {e:.3f} {self.cy:.3f})'

    def pts(self, ps):
        return [self.proj(*p) for p in ps]

    def build(self, ghosts=True):
        W, th = self.W, self.th
        d = sin_ = math.sin(th)
        out = []
        # Tread: ribs between the front face and the back, split by three grooves.
        edges = [0, -0.2, -0.235, -0.385, -0.42, -W]
        for k in range(0, len(edges), 2):
            z1, z2 = edges[k], edges[k + 1]
            front = [(math.cos(math.radians(a)), math.sin(math.radians(a)), z1) for a in np.linspace(-90, 90, 32)]
            back = [(math.cos(math.radians(a)), math.sin(math.radians(a)), z2) for a in np.linspace(90, -90, 32)]
            out.append(('ink', P(self.pts(front + back))))
        # Sidewall, front face.
        out.append(('ink', P(self.pts(ellipse_pts(1.0, 0))) + P(self.pts(ellipse_pts(0.765, 0)[::-1]))))
        # Inner barrel: the far inside wall of the rim, a crescent on the left.
        r, zb = 0.715, -0.5
        dx = (-zb) * sin_ / math.cos(th)  # shift of the back opening, in face u units
        yi = math.sqrt(max(0.0, r * r - (dx / 2) ** 2))
        a_top = math.degrees(math.atan2(-yi, dx / 2))
        a_bot = math.degrees(math.atan2(yi, dx / 2))
        front = [(r * math.cos(math.radians(a)), r * math.sin(math.radians(a)), 0) for a in np.linspace(a_top, a_bot - 360, 80)]
        a_top_b = math.degrees(math.atan2(yi, -dx / 2))
        back = [(r * math.cos(math.radians(a)), r * math.sin(math.radians(a)), zb) for a in np.linspace(a_top_b, a_top_b + (360 - 2 * a_top_b) if False else 360 - a_top_b, 80)]
        # back opening's left arc from bottom intersection back up to the top
        back = [(r * math.cos(math.radians(a)), r * math.sin(math.radians(a)), zb) for a in np.linspace(180 - math.degrees(math.atan2(yi, dx / 2)) + 0, -180 + math.degrees(math.atan2(yi, dx / 2)), 2)]
        out.append(('faint', P(self.pts(ellipse_pts(r, 0)))))
        out.append(('mid', self._crescent(r, zb)))
        # Brake disc (spins), drilled, behind the spokes.
        disc = f'M-0.6 0a0.6 0.6 0 1 0 1.2 0a0.6 0.6 0 1 0 -1.2 0zM-0.29 0a0.29 0.29 0 1 1 0.58 0a0.29 0.29 0 1 1 -0.58 0z'
        holes = ''
        for ring, n, off in [(0.38, 12, 0), (0.46, 12, 15), (0.54, 12, 7)]:
            for i in range(n):
                a = math.radians(360 / n * i + off)
                x, y = ring * math.cos(a), ring * math.sin(a)
                holes += f'M{x - 0.018:.3f} {y:.3f}a0.018 0.018 0 1 0 0.036 0a0.018 0.018 0 1 0 -0.036 0z'
        out.append(('g', self.matrix(-0.34), 'spin', [('disc', disc + holes, 'evenodd')]))
        # Caliper (fixed), upper rear.
        cal = self._sector(0.44, 0.665, -212, -148, rounded=0.05)
        slot = self._sector(0.52, 0.585, -204, -156, rounded=0.03)
        out.append(('g', self.matrix(-0.22), None, [('accent', cal), ('mid', slot)]))
        # Spokes (spin) with a side face for thickness and motion ghosts.
        sp = self._spokes()
        kids = []
        if ghosts:
            for rot, cls in [(-24, 'ghost3'), (-20, 'ghost3'), (-16, 'ghost2'), (-12, 'ghost2'), (-8, 'ghost1'), (-4, 'ghost1')]:
                kids.append(('use', cls, rot))
        self.spokes_d = sp
        out.append(('g', self.matrix(-0.17), 'spin', [('use', 'mid', 0)]))
        out.append(('g', self.matrix(-0.06), 'spin', kids + [('use', 'ink', 0)]))
        # Hub nut.
        hub = 'M-0.13 0a0.13 0.13 0 1 0 0.26 0a0.13 0.13 0 1 0 -0.26 0z'
        nut = ''.join(
            ('M' if i == 0 else 'L') + f'{0.085 * math.cos(math.radians(60 * i + 30)):.3f} {0.085 * math.sin(math.radians(60 * i + 30)):.3f}'
            for i in range(6)
        ) + 'Z'
        out.append(('g', self.matrix(-0.04), None, [('ink', hub), ('accent', nut)]))
        # Rim lip.
        out.append(('ink', P(self.pts(ellipse_pts(0.745, 0))) + P(self.pts(ellipse_pts(0.715, 0)[::-1]))))
        # Sidewall stripe, motion-blurred: tapering arcs trailing the way the wheel came from.
        stripe = ''
        for a_head, span, r0, w in [(-28, 120, 0.875, 0.075), (152, 120, 0.875, 0.075), (52, 60, 0.875, 0.04), (232, 60, 0.875, 0.04)]:
            stripe += self._streak(a_head, span, r0, w)
        out.append(('g', self.matrix(0), 'spin', [('accent', stripe)]))
        return out

    def _crescent(self, r, zb):
        """Visible inner wall of the rim barrel: front opening minus the back opening."""
        th = self.th
        # In projected face units the back opening shifts right by -zb*sin(th); intersection at half that.
        shift = -zb * math.sin(th)
        a = math.cos(th)
        # ellipse x = a*r*cos(t) (front), y = r*sin(t); intersect at x = shift/2.
        c = (shift / 2) / (a * r)
        t0 = math.acos(max(-1, min(1, c)))  # top/bottom intersections at t = ±t0
        front = [(r * math.cos(t), r * math.sin(t), 0) for t in np.linspace(t0, 2 * math.pi - t0, 40)]
        # back ellipse: x = shift + a*r*cos(t'), intersection where cos(t') = -c
        t1 = math.acos(max(-1, min(1, -c)))
        back = [(r * math.cos(t), r * math.sin(t), zb) for t in np.linspace(2 * math.pi - t1, t1, 40)]
        return P(self.pts(front + back))

    @staticmethod
    def _sector(r0, r1, a0, a1, n=30, rounded=0.0):
        rm, h = (r0 + r1) / 2, (r1 - r0) / 2
        pts = []
        # a stadium bent along the arc: straight sides along radii rm +- h, round caps at each end
        for a in np.linspace(a0, a1, n):
            pts.append((r1 * math.cos(math.radians(a)), r1 * math.sin(math.radians(a))))
        ae = math.radians(a1)
        cx, cy = rm * math.cos(ae), rm * math.sin(ae)
        for k in np.linspace(0, 180, 12)[1:-1]:
            b = ae + math.radians(k)
            pts.append((cx + h * math.cos(b), cy + h * math.sin(b)))
        for a in np.linspace(a1, a0, n):
            pts.append((r0 * math.cos(math.radians(a)), r0 * math.sin(math.radians(a))))
        ae = math.radians(a0)
        cx, cy = rm * math.cos(ae), rm * math.sin(ae)
        for k in np.linspace(180, 360, 12)[1:-1]:
            b = ae + math.radians(k)
            pts.append((cx + h * math.cos(b), cy + h * math.sin(b)))
        return P(pts, 3)

    @staticmethod
    def _spokes(pairs=5):
        d = ''
        for k in range(pairs):
            a = -90 + 360 / pairs * k
            for side in (-1, 1):
                L, R = [], []
                for i in range(11):
                    t = i / 10
                    r = 0.11 + (0.735 - 0.11) * t
                    ang = math.radians(a + side * 9.5 * t**1.2 + 12 * t)  # split into a Y and sweep forward
                    w = 0.15 - 0.075 * t
                    x, y = r * math.cos(ang), r * math.sin(ang)
                    nx, ny = -math.sin(ang), math.cos(ang)
                    L.append((x + nx * w / 2, y + ny * w / 2))
                    R.append((x - nx * w / 2, y - ny * w / 2))
                d += P(L + R[::-1], 3)
        return d

    @staticmethod
    def _streak(a_head, span, r, w, n=40):
        """An arc that is full width at its head and tapers to nothing over `span` degrees behind it."""
        o, i = [], []
        for k in range(n + 1):
            t = k / n
            a = math.radians(a_head - span * t)
            ww = w * (1 - t) ** 1.6
            o.append(((r + ww / 2) * math.cos(a), (r + ww / 2) * math.sin(a)))
            i.append(((r - ww / 2) * math.cos(a), (r - ww / 2) * math.sin(a)))
        return P(o + i[::-1], 3)


def render(items, cl=lambda c: f'class="{c}"'):
    """items -> SVG markup; cl(name) gives the attribute(s) for a paint class."""
    s = ''
    for it in items:
        if it[0] == 'g':
            _, tr, cls, kids = it
            inner = render(kids, cl)
            if cls:  # a spinning group: an unpainted unit circle keeps its box centred on the hub
                s += f'<g transform="{tr}"><g {cl(cls)}><circle r="1" fill="none"/>{inner}</g></g>'
            else:
                s += f'<g transform="{tr}">{inner}</g>'
        elif it[0] == 'use':
            _, cls, rot = it
            r = f' transform="rotate({rot})"' if rot else ''
            s += f'<use href="#torq-spokes" {cl(cls)}{r}/>'
        else:
            cls, d = it[0], it[1]
            fr = ' fill-rule="evenodd"' if (len(it) > 2 or cls == 'ink') else ''
            s += f'<path {cl(cls)} d="{d}"{fr}/>'
    return s


def poly_bounds(items, w):
    xs = []
    for it in items:
        if it[0] in ('ink', 'mid', 'faint'):
            for seg in it[1].split('M')[1:]:
                for pt in seg.replace('Z', '').split('L'):
                    xs.append(float(pt.split()[0]))
    return min(xs), max(xs)


def build(font, text, size_k=1.08, slant_deg=None, track=0.0, streaks=True, theta=34.0, ghosts=True, gap=0.0):
    gs = font.getGlyphSet()
    cmap = font.getBestCmap()
    hmtx = font['hmtx']
    upm = font['head'].unitsPerEm
    cap = font['OS/2'].sCapHeight
    xh = font['OS/2'].sxHeight
    SC = CAP / cap
    ia = font['post'].italicAngle
    letter_t = 0.0 if ia else math.tan(math.radians(slant_deg or 12))
    wheel_t = math.tan(math.radians(-ia)) if ia else letter_t
    x = 4.0
    letters, polys = '', []
    wheel = None
    for ch in text:
        g = cmap[ord(ch)]
        adv = hmtx[g][0] * SC
        lsb = hmtx[g][1] * SC
        if ch in 'Oo':
            bp = BoundsPen(gs)
            gs[g].draw(bp)
            gx0, gy0, gx1, gy1 = [v * SC for v in bp.bounds]
            h = (CAP if ch == 'O' else xh * SC) * size_k
            R = h / 2
            cy = BASE + 0.02 * CAP - R
            w0 = Wheel(0, cy, R, BASE, wheel_t, theta)
            it0 = w0.build(ghosts)
            mn, mx = poly_bounds(it0, w0)
            ww = mx - mn
            rsb = adv - gx1
            x += gap
            wheel = Wheel(x + gx0 - mn, cy, R, BASE, wheel_t, theta)
            wheel_items = wheel.build(ghosts)
            wl = x + gx0
            x = x + gx0 + ww + rsb + track
            wheel_box = (wl, cy - R, x - rsb, cy + R)
            continue
        pen = SVGPathPen(gs)
        tr = (SC, 0, SC * letter_t, -SC, x, BASE)
        gs[g].draw(TransformPen(pen, tr))
        pp = Poly(gs)
        gs[g].draw(TransformPen(pp, tr))
        letters += re.sub(r'(\d+\.\d{2})\d+', r'\1', pen.getCommands())
        polys += pp.polys
        x += adv + track
    end = x
    # Speed streaks: tapered lines trailing left from the wheel's back edge, broken around letters.
    sl = ''
    minx = 0.0
    if streaks and wheel:
        RES = 16
        Wd, Hd = int(end + 60), 110
        m = np.zeros((Hd * RES, (Wd + 60) * RES), np.uint8)
        off = 60
        for p in polys:
            cv2.fillPoly(m, [np.array([[(px + off) * RES, py * RES] for px, py in p], np.int32)], 255)
        m = cv2.dilate(m, np.ones((int(3.2 * RES), int(3.2 * RES)), np.uint8))
        wl, wt, wr, wb = wheel_box
        R = (wb - wt) / 2
        cyw = (wt + wb) / 2
        for dy, length, th in [(-0.42, 40, 1.9), (0.02, 58, 2.6), (0.46, 34, 1.9)]:
            y = cyw + dy * R
            # where the wheel's silhouette starts on this row
            xs_w = wl + R * 0.18 + (1 - math.sqrt(max(0, 1 - dy * dy))) * R * 0.83 + wheel_t * (BASE - y) - wheel_t * (BASE - cyw)
            stop = xs_w - 2.4
            start = stop - length
            row = m[int(y * RES)]
            xs_ = np.arange(int((start + off) * RES), int((stop + off) * RES))
            free = row[np.clip(xs_, 0, row.size - 1)] == 0
            run = None
            for i, f in enumerate(list(free) + [False]):
                if f and run is None:
                    run = i
                elif not f and run is not None:
                    a = xs_[run] / RES - off
                    b = xs_[i - 1] / RES - off
                    if b - a > 2:
                        # taper: thickness grows toward the wheel
                        ta = th * max(0.15, (a - start) / length)
                        tb = th * max(0.15, (b - start) / length)
                        sl += f'M{a:.2f} {y - ta / 2:.2f}L{b:.2f} {y - tb / 2:.2f}L{b:.2f} {y + tb / 2:.2f}L{a:.2f} {y + ta / 2:.2f}Z'
                        minx = min(minx, a)
                    run = None
    vb = (min(0, minx) - 2, 8, end + 2 - (min(0, minx) - 2), 82)
    return dict(ys=(min(py for p in polys for _, py in p), max(py for p in polys for _, py in p)), letters=letters, wheel=render(wheel_items), items=wheel_items, spokes=wheel.spokes_d, streaks=sl, vb=vb, slant=wheel_t, theta=theta)


fonts = {
    'archivo': load('Archivo-Italic[wdth,wght].ttf', {'wdth': 125, 'wght': 800}),
    'saira': load('Saira-Italic[wdth,wght].ttf', {'wdth': 125, 'wght': 700}),
    'michroma': load('Michroma-Regular.ttf'),

}
V = {}
V['A · Saira Expanded Bold Italic'] = build(fonts['saira'], 'TORQ', track=1.5, gap=1.5)
V['B · Archivo Expanded ExtraBold Italic'] = build(fonts['archivo'], 'TORQ', track=4, gap=9)
V['C · Michroma, slanted'] = build(fonts['michroma'], 'TORQ', track=1.5, gap=8)
json.dump({k: {kk: vv for kk, vv in v.items() if kk != 'items'} for k, v in V.items()}, open(OUT, 'w'))

# Emit the chosen variant into the site: python supercar.py <fonts> <json> '<variant name>'
if len(sys.argv) > 3:
    import re
    v = V[sys.argv[3]]
    ROOT = __import__('os').path.join(__import__('os').path.dirname(__import__('os').path.abspath(__file__)), '../../../')
    ys = v['ys']
    top = min(min(ys), BASE + 0.02 * CAP - CAP * 1.08) - 1.5
    bottom = max(ys) + 1.5
    x0, _, w, _ = v['vb']
    vb = f'{x0:.1f} {top:.1f} {w:.1f} {bottom - top:.1f}'
    aspect = w / (bottom - top)
    # Site component: paints by CSS module class.
    jsx = render(v['items'], lambda c: f'className={{styles.{c}}}')
    jsx = jsx.replace('fill-rule=', 'fillRule=')
    jsx = re.sub(r' d="([^"]{60,})"', lambda m: ' d="' + m.group(1) + '"', jsx)
    tsx = f'''import styles from './logo.module.css'

// The Torq wordmark: Saira Expanded Bold Italic, outlined, with the O drawn as a supercar wheel seen three-quarter
// on. Tread, low-profile sidewall with a Torq-blue stripe blurred by speed, recessed rim, drilled disc, caliper,
// five forged twin spokes with motion ghosts and a centre-lock nut, and speed streaks trailing behind. Generated
// from the font by apps/docs/scripts/logo.py; assets/logo*.svg hold the same drawing with fixed colours.
const letters =
  '{v['letters']}'
const streaks =
  '{v['streaks']}'
const spokes =
  '{v['spokes']}'

/** The Torq wordmark in the current text colour with Torq-blue details. Its wheel spins while its link is hovered. */
export function Logo({{ className = 'h-6 w-auto' }}: {{ className?: string }}) {{
  return (
    <svg viewBox="{vb}" role="img" aria-label="Torq" className={{`${{styles.logo}} ${{className}}`}}>
      <defs>
        <path id="torq-spokes" d={{spokes}} />
      </defs>
      <path className={{styles.streak}} d={{streaks}} />
      <path className={{styles.ink}} d={{letters}} />
      {jsx}
    </svg>
  )
}}
'''
    open(ROOT + 'apps/docs/components/logo.tsx', 'w').write(tsx)
    # Static files: fixed colours, spokes written out in full.
    def static(fg, ac, name):
        paint = {
            'ink': f'fill="{fg}"', 'mid': f'fill="{fg}" fill-opacity=".6"', 'faint': f'fill="{fg}" fill-opacity=".1"',
            'disc': f'fill="{fg}" fill-opacity=".26"', 'ghost1': f'fill="{fg}" fill-opacity=".14"',
            'ghost2': f'fill="{fg}" fill-opacity=".08"', 'ghost3': f'fill="{fg}" fill-opacity=".04"',
            'accent': f'fill="{ac}"', 'spin': '',
        }
        body = render(v['items'], lambda c: paint[c])
        body = re.sub(r'<use href="#torq-spokes" ([^/]*?)/>', lambda m: f'<path d="{v["spokes"]}" {m.group(1).strip()}/>', body)
        body = body.replace('<g >', '<g>')
        svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb}">\n  <title>Torq</title>\n'
               f'  <path d="{v["streaks"]}" fill="{fg}" fill-opacity=".55"/>\n  <path d="{v["letters"]}" fill="{fg}"/>\n  {body}\n</svg>\n')
        open(ROOT + name, 'w').write(svg)
    for name, fg, ac in [('apps/docs/public/logo.svg', '#0b1020', '#1d5cff'), ('apps/docs/public/logo-white.svg', '#ffffff', '#5b8cff'),
                         ('assets/logo.svg', '#0b1020', '#1d5cff'), ('assets/logo-white.svg', '#ffffff', '#5b8cff'),
                         ('assets/logo-blue.svg', '#1d5cff', '#0b1020')]:
        static(fg, ac, name)
    print('viewBox', vb, 'aspect', round(aspect, 3))

    # Favicon: the wheel alone, white on a navy tile with a Torq-blue stripe. It leaves out the motion ghosts and the
    # drilled holes, which are noise at 16 to 32 pixels.
    def icon(size=64, pad=7, fg='#ffffff', ac='#5b8cff', tile='#0b1020'):
        def page_pts(items):
            return [tuple(map(float, q.split())) for it in items if it[0] in ('ink', 'mid', 'faint')
                    for seg in it[1].split('M')[1:] for q in seg.replace('Z', '').split('L')]
        pts = page_pts(Wheel(0, 0, 1, 0, v['slant'], v['theta']).build(False))
        x0, x1 = min(q[0] for q in pts), max(q[0] for q in pts)
        y0, y1 = min(q[1] for q in pts), max(q[1] for q in pts)
        s = (size - 2 * pad) / max(x1 - x0, y1 - y0)
        cy = size / 2 - s * (y0 + y1) / 2
        w = Wheel(size / 2 - s * (x0 + x1) / 2, cy, s, cy, v['slant'], v['theta'])
        items = []
        for it in w.build(False):
            if it[0] in ('ink', 'mid', 'faint'):  # page units: one decimal is plenty
                it = (it[0], re.sub(r'(\d+\.\d)\d+', r'\1', it[1])) + tuple(it[2:])
            elif it[0] == 'g' and it[3] and it[3][0][0] == 'disc':
                it = it[:3] + ([('disc', 'z'.join(it[3][0][1].split('z')[:2]) + 'z', 'evenodd')],)
            items.append(it)
        paint = {'ink': f'fill="{fg}"', 'mid': f'fill="{fg}" fill-opacity=".6"', 'faint': f'fill="{fg}" fill-opacity=".12"',
                 'disc': f'fill="{fg}" fill-opacity=".3"', 'accent': f'fill="{ac}"', 'spin': ''}
        body = render(items, lambda c: paint[c]).replace('<circle r="1" fill="none"/>', '').replace('<g >', '<g>')
        body = re.sub(r'<g>(.*?)</g>', r'\1', body)
        body = body.replace('<use href="#torq-spokes" ', f'<path d="{w.spokes_d}" ')
        open(ROOT + 'apps/docs/app/icon.svg', 'w').write(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}">\n  <title>Torq</title>\n'
            f'  <rect width="{size}" height="{size}" rx="15" fill="{tile}"/>\n  {body}\n</svg>\n')
    icon()
