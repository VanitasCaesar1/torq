// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
'use client'

import { useEffect, useRef } from 'react'
import { withBase } from '@/lib/site'
import styles from './site.module.css'

/** Ordered dithering thresholds: an 8×8 Bayer matrix, so a photo's shading bands finely. */
const BAYER = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
]

/** One dot per this many CSS pixels. */
const CELL = 2

type Rgb = [number, number, number]

export interface DitherArt {
  /** A photo under `public/`, as an absolute path without the base path. */
  src: string
  /** The brightness that prints as the darkest and the lightest tone, 0 to 1. */
  levels?: [black: number, white: number]
  /** A curve on the tones after `levels`; above 1 darkens the middle tones. */
  gamma?: number
  /** Prints dark parts light and light parts dark. */
  invert?: boolean
  /** Crops in past `object-fit: cover`. */
  zoom?: number
  /** Where the crop sits across, 0 to 1. */
  x?: number
  /** Where the crop sits down, 0 to 1. */
  top?: number
  /** A rectangle of the photo as fractions, stretched to fill the box; overrides the crop above. */
  crop?: [left: number, top: number, right: number, bottom: number]
}

/**
 * A photo printed in dithered dots in the site's `--dither` tones. It covers its positioned parent and
 * redraws when the parent resizes or the theme changes.
 */
export function Dither({ art }: { art: DitherArt }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const box = canvas?.parentElement
    if (!canvas || !box) return
    const photo = new Image()
    const draw = () => {
      if (photo.naturalWidth > 0) drawDither(canvas, box, photo, art)
    }
    photo.onload = draw
    photo.src = withBase(art.src)
    const resize = new ResizeObserver(draw)
    resize.observe(box)
    // Fumadocs switches themes with a class on <html>.
    const theme = new MutationObserver(draw)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    void document.fonts.ready.then(draw)
    return () => {
      photo.onload = null
      resize.disconnect()
      theme.disconnect()
    }
  }, [art])

  return <canvas ref={ref} aria-hidden className={styles.dither} />
}

function drawDither(canvas: HTMLCanvasElement, box: HTMLElement, photo: HTMLImageElement, art: DitherArt) {
  const { width, height } = box.getBoundingClientRect()
  const cols = Math.max(1, Math.ceil(width / CELL))
  const rows = Math.max(1, Math.ceil(height / CELL))
  const scratch = document.createElement('canvas')
  scratch.width = cols
  scratch.height = rows
  const sampler = scratch.getContext('2d', { willReadFrequently: true })
  const context = canvas.getContext('2d')
  if (!sampler || !context) return

  const W = photo.naturalWidth
  const H = photo.naturalHeight
  if (art.crop) {
    const [left, top, right, bottom] = art.crop
    sampler.drawImage(photo, left * W, top * H, (right - left) * W, (bottom - top) * H, 0, 0, cols, rows)
  } else {
    const scale = Math.max(cols / W, rows / H) * (art.zoom ?? 1)
    const cropWidth = cols / scale
    const cropHeight = rows / scale
    const x = (W - cropWidth) * (art.x ?? 0.5)
    const y = (H - cropHeight) * (art.top ?? 0.5)
    sampler.drawImage(photo, x, y, cropWidth, cropHeight, 0, 0, cols, rows)
  }

  const source = sampler.getImageData(0, 0, cols, rows).data
  const tones = palette(box)
  if (tones.length === 0) return
  const [black, white] = art.levels ?? [0.1, 0.9]
  const gamma = art.gamma ?? 1
  canvas.width = cols
  canvas.height = rows
  const image = context.createImageData(cols, rows)
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = (y * cols + x) * 4
      const luminance =
        (0.2126 * (source[i] ?? 0) + 0.7152 * (source[i + 1] ?? 0) + 0.0722 * (source[i + 2] ?? 0)) / 255
      const brightness = art.invert ? 1 - luminance : luminance
      const level = Math.max(0, Math.min(1, (brightness - black) / (white - black))) ** gamma
      const [r, g, b] = toneAt(level, tones, x, y)
      image.data[i] = r
      image.data[i + 1] = g
      image.data[i + 2] = b
      image.data[i + 3] = 255
    }
  }
  context.putImageData(image, 0, 0)
}

/** The tone a level dithers to at a cell: its band, or the next one up past the cell's threshold. */
function toneAt(level: number, tones: Rgb[], x: number, y: number): Rgb {
  const scaled = level * (tones.length - 1)
  const base = Math.floor(scaled)
  const threshold = ((BAYER[y % 8]?.[x % 8] ?? 0) + 0.5) / 64
  const index = Math.min(tones.length - 1, base + (scaled - base > threshold ? 1 : 0))
  return tones[index] ?? [0, 0, 0]
}

/** The `--dither` tones in scope at `element`, darkest to lightest for the current theme. */
function palette(element: HTMLElement): Rgb[] {
  return getComputedStyle(element).getPropertyValue('--dither').trim().split(/\s+/).filter(Boolean).map(hexToRgb)
}

function hexToRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.replace('#', ''), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}
