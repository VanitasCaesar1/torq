"""Trace the red car in the hero clip into clean ink lines. See public/video/README.md for the whole recipe.

XDoG (extended difference of Gaussians) draws the lines; specks are dropped; and only the
lines around the car and along the road under it are kept, so the trees behind leave no noise.

    python3 car-lines.py <cropped colour frames dir> <out dir> [frame numbers to render only]

Needs opencv-python-headless and numpy.
"""
import sys, glob, os
import cv2
import numpy as np

src, out = sys.argv[1], sys.argv[2]
only = sys.argv[3:]  # optional frame numbers to render, for tuning
os.makedirs(out, exist_ok=True)
files = sorted(glob.glob(f"{src}/*.png"))

# 1. Find the car in every frame from its red paint, then smooth the boxes over time.
boxes = []
for f in files:
    hsv = cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2HSV)
    h, s, v = cv2.split(hsv)
    red = (((h < 9) | (h > 170)) & (s > 100) & (v > 40)).astype(np.uint8)
    red = cv2.morphologyEx(red, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    red = cv2.morphologyEx(red, cv2.MORPH_CLOSE, np.ones((25, 25), np.uint8))
    n, _, stats, _ = cv2.connectedComponentsWithStats(red)
    # The paint splits at door seams and wheel arches: join the big red pieces near the biggest.
    i = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    bx0, by0, bw, bh = stats[i, :4]
    parts = [
        stats[j, :4]
        for j in range(1, n)
        if stats[j, 4] >= 1500
        and stats[j, 0] < bx0 + bw + 400 and stats[j, 0] + stats[j, 2] > bx0 - 400
        and abs((stats[j, 1] + stats[j, 3] / 2) - (by0 + bh / 2)) < 150
    ]
    x = min(p[0] for p in parts); y = min(p[1] for p in parts)
    x1 = max(p[0] + p[2] for p in parts); y1 = max(p[1] + p[3] for p in parts)
    boxes.append((x, y, x1, y1))
boxes = np.array(boxes, float)
# A passing tree hides one end of the car now and then, which shortens its box.
# The car's size is constant and it drifts smoothly in the crop, so fit its
# position over time from the frames where it is whole, at its median size.
w = boxes[:, 2] - boxes[:, 0]
hh_ = boxes[:, 3] - boxes[:, 1]
W_car, H_car = np.median(w), np.median(hh_)
whole = (w > 0.96 * W_car) & (hh_ > 0.9 * H_car)
t = np.arange(len(boxes))
fx = np.polyfit(t[whole], boxes[whole, 0], 3)
fy = np.polyfit(t[whole], boxes[whole, 3], 3)
x0s = np.polyval(fx, t)
y1s = np.polyval(fy, t)
smooth = np.stack([x0s, y1s - H_car, x0s + W_car, y1s], axis=1)
print("car", W_car, H_car, "whole frames", whole.sum(), "of", len(boxes))

H, W = 1046, 2304
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)


def soft_rect(x0, y0, x1, y1, feather):
    """1 inside the box, falling to 0 over `feather` px outside it."""
    dx = np.maximum(np.maximum(x0 - xx, xx - x1), 0)
    dy = np.maximum(np.maximum(y0 - yy, yy - y1), 0)
    d = np.sqrt(dx * dx + dy * dy)
    return np.clip(1 - d / feather, 0, 1) ** 2


def xdog(gray, sigma=2.0, k=1.6, p=30.0, eps=0.08, phi=0.35):
    g = gray.astype(np.float32) / 255
    a = cv2.GaussianBlur(g, (0, 0), sigma)
    b = cv2.GaussianBlur(g, (0, 0), sigma * k)
    d = ((1 + p) * a - p * b) * 255 / 100  # roughly -1..1 at edges
    e = np.where(d >= eps, 1.0, 1.0 + np.tanh(phi * 100 * (d - eps) / 10))
    return np.clip(e, 0, 1)  # 1 = paper, 0 = ink


xfade_side = np.clip(np.minimum(xx, W - xx) / 420, 0, 1)

for n, f in enumerate(files, 1):
    if only and str(n) not in only:
        continue
    img = cv2.imread(f)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    gray = cv2.bilateralFilter(gray, 9, 30, 7)
    ink = 1 - xdog(gray)
    # Drop specks: components under a minimum area.
    hard = (ink > 0.5).astype(np.uint8)
    cnt, lab, st, _ = cv2.connectedComponentsWithStats(hard, connectivity=8)
    keep = np.zeros(cnt, np.float32)
    keep[1:] = (st[1:, cv2.CC_STAT_AREA] >= 120).astype(np.float32)
    grown = cv2.dilate((keep[lab] > 0).astype(np.uint8), np.ones((3, 3), np.uint8))
    ink = ink * grown

    x0, y0, x1, y1 = smooth[n - 1]
    hgt = y1 - y0
    car = soft_rect(x0 - 30, y0 - 15, x1 + 30, y1 + 50, 70)
    road = soft_rect(-1e4, y1 - 0.62 * hgt, 1e4, y1 + 40, 40) * xfade_side
    mask = np.maximum(car, road * 0.9)
    paper = 1 - ink * mask
    cv2.imwrite(f"{out}/{n:03d}.png", np.clip(paper * 255, 0, 255).astype(np.uint8))
print("done", len(files))
