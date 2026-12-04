"""Hold the hero car still on its wheels and join the clip into a seamless loop. See public/video/README.md.

    python3 car-loop.py frames <src.mp4> <out dir>   # stabilised colour frames, for car-lines.py
    python3 car-loop.py join <lines dir> <out dir>   # car-lines.py's traced frames, joined into the loop

The camera falls back and climbs while the car drives, so the car shrinks and drifts in the source. `frames` finds
both wheel centres in every frame and maps each frame so the wheels sit at the same two points of the output, which
keeps the car the same size and in the same place. The loop runs from START to END - 1: END is the frame whose car
and wheel spokes line up best with START's, so the last frame leads straight back into the first.

`join` blends the last BLEND frames into the BLEND frames before START. Each side's ink is scaled up to full
strength by the middle of the blend, so lines both frames share never fade, and only the reflections change.

Needs opencv-python-headless and numpy.
"""
import json
import os
import sys

import cv2
import numpy as np

START, END, BLEND = 101, 190, 8  # source frames (from 0) at 29.97 fps
REF = 99  # the frame the wheels are first found in
OUT_W, OUT_H = 2304, 1046
REAR, FRONT = np.array([979.0, 663.0]), np.array([1486.0, 663.0])  # wheel centres in the output
BAND = (450, 760)  # rows of the half-size frame the wheels stay within


def read_band(path):
    """Every frame at half size, grey, cut to the band the wheels move in; and the reference frame in colour."""
    cap, band, ref = cv2.VideoCapture(path), [], None
    while True:
        ok, frame = cap.read()
        if not ok:
            return band, ref
        half = cv2.resize(frame, (frame.shape[1] // 2, frame.shape[0] // 2), interpolation=cv2.INTER_AREA)
        if len(band) == REF:
            ref = half
        band.append(cv2.cvtColor(half, cv2.COLOR_BGR2GRAY)[BAND[0] : BAND[1]])


def circles(gray, x0, y0, x1, y1, r_min, r_max):
    """Circles found in a box of the band, in band coordinates."""
    x0, y0 = max(0, int(x0)), max(0, int(y0))
    found = cv2.HoughCircles(
        gray[y0 : int(y1), x0 : int(x1)], cv2.HOUGH_GRADIENT_ALT, 1, 20, param1=120, param2=0.5,
        minRadius=int(r_min), maxRadius=int(r_max) + 1,
    )
    return [] if found is None else [(x + x0, y + y0, r) for x, y, r in found[0]]


def find_wheels(band, ref):
    """Both wheel centres (half-size band coordinates) in every frame; NaN where a wheel is not found."""
    # In the reference frame: the car from its red paint, then the two rims in its lower half.
    h, s, v = cv2.split(cv2.cvtColor(ref, cv2.COLOR_BGR2HSV))
    red = (((h < 9) | (h > 170)) & (s > 100) & (v > 40)).astype(np.uint8)
    red = cv2.morphologyEx(red, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
    n, _, stats, _ = cv2.connectedComponentsWithStats(red)
    x, y, w, hh = stats[1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA])), :4]
    rims = circles(band[REF], x, y + hh / 2 - BAND[0], x + w, y + hh + 30 - BAND[0], 0.045 * w, 0.075 * w)
    rims.sort(key=lambda c: c[0])
    start = np.array([rims[0], rims[-1]])  # rear and front: the leftmost and rightmost rims
    wheels = np.full((len(band), 2, 2), np.nan)
    wheels[REF] = start[:, :2]
    # Then frame by frame, outwards from the reference, each wheel near where its motion says it should be.
    for order in (range(REF + 1, len(band)), range(REF - 1, -1, -1)):
        pos, vel, r = start[:, :2].copy(), np.zeros((2, 2)), start[:, 2].copy()
        for k in order:
            for i in range(2):
                px, py = pos[i] + vel[i]
                m = 1.6 * r[i] + 10
                near = [c for c in circles(band[k], px - m, py - m, px + m, py + m, 0.8 * r[i], 1.25 * r[i])
                        if np.hypot(c[0] - px, c[1] - py) < 1.5 * r[i]]
                if near:
                    c = min(near, key=lambda c: np.hypot(c[0] - px, c[1] - py))
                    vel[i] = np.array(c[:2]) - pos[i]
                    pos[i], r[i] = c[:2], c[2]
                    wheels[k, i] = c[:2]
                else:
                    pos[i] = pos[i] + vel[i]
    return wheels


def smooth_path(v, win=15, deg=2, tol=2.0):
    """A local quadratic fit through time that ignores misses and outliers (more than tol px off)."""
    t, good = np.arange(len(v)), ~np.isnan(v)
    for _ in range(5):
        out, h = np.empty(len(v)), win // 2
        for i in range(len(v)):
            lo, hi = max(0, i - h), min(len(v), i + h + 1)
            g = good[lo:hi]
            tt = np.arange(lo, hi)[g]
            out[i] = np.polyval(np.polyfit(tt, v[lo:hi][g], deg), i) if len(tt) > deg + 2 else np.interp(i, t[good], v[good])
        good = ~np.isnan(v) & (np.abs(np.nan_to_num(v) - out) < tol)
    return out


def similarity(a0, a1, b0, b1):
    """The 2x3 rotation, scale and shift taking points a0, a1 onto b0, b1."""
    va, vb = a1 - a0, b1 - b0
    s = np.hypot(*vb) / np.hypot(*va)
    t = np.arctan2(vb[1], vb[0]) - np.arctan2(va[1], va[0])
    rot = s * np.array([[np.cos(t), -np.sin(t)], [np.sin(t), np.cos(t)]])
    return np.hstack([rot, (b0 - rot @ a0)[:, None]])


def frames(src, out):
    band, ref = read_band(src)
    wheels = find_wheels(band, ref)
    print('wheels found in', int((~np.isnan(wheels[:, :, 0])).all(1).sum()), 'of', len(band), 'frames')
    path = np.stack([smooth_path(wheels[:, i, j]) for i in range(2) for j in range(2)], 1).reshape(-1, 2, 2)
    path[:, :, 1] += BAND[0]
    path *= 2  # half size to full size
    os.makedirs(out, exist_ok=True)
    cap = cv2.VideoCapture(src)
    for k in range(END):
        ok, frame = cap.read()
        if k < START - BLEND:
            continue
        m = similarity(REAR, FRONT, path[k, 0], path[k, 1])  # output pixel -> source pixel
        img = cv2.warpAffine(frame, m, (OUT_W, OUT_H), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP,
                             borderMode=cv2.BORDER_REPLICATE)
        cv2.imwrite(f'{out}/{k - (START - BLEND) + 1:03d}.png', img)
    print('wrote', END - (START - BLEND), 'frames: source', START - BLEND, 'to', END - 1)


def join(lines, out):
    os.makedirs(out, exist_ok=True)
    first, length = START - BLEND, END - START

    def ink(k):  # 1 where the traced frame for source frame k has ink, 0 on paper
        return 1 - cv2.imread(f'{lines}/{k - first + 1:03d}.png', cv2.IMREAD_GRAYSCALE).astype(np.float32) / 255

    for i in range(length):
        k = START + i
        a = ink(k)
        if i >= length - BLEND:
            t = (i - (length - BLEND) + 1) / (BLEND + 1)
            a = np.maximum(a * min(1, 2 * (1 - t)), ink(k - length) * min(1, 2 * t))
        cv2.imwrite(f'{out}/{i + 1:03d}.png', np.clip((1 - a) * 255, 0, 255).astype(np.uint8))
    print('loop of', length, 'frames')


if __name__ == '__main__':
    {'frames': frames, 'join': join}[sys.argv[1]](*sys.argv[2:])
