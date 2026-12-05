/**
 * Chart colours (docs/designs/dashboard.md, Design principles 3 and the review rubric 3): chart series use only cool
 * hues, so they never look like a state; every series is at least 3:1 against the panel; the series can be told
 * apart; and the newest release is the accent. The threshold line is the one warm line, and it is a state colour.
 */
import { contrast, parseColor, readTokens, type Rgba } from './lib/css'

const SERIES = ['--tq-series-1', '--tq-series-2', '--tq-series-3'] as const
const NEUTRAL_SERIES = ['--tq-series-older', '--tq-series-store'] as const
// The two neutrals (an older release, the store build) are also told apart by their line style, so 12 is enough.
const MIN_DISTANCE = 12

function hsl([r, g, b]: Rgba): { h: number; s: number } {
  const [R, G, B] = [r / 255, g / 255, b / 255]
  const max = Math.max(R, G, B)
  const min = Math.min(R, G, B)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return { h: 0, s: 0 }
  const s = d / (1 - Math.abs(2 * l - 1))
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4
  return { h: (h * 60 + 360) % 360, s }
}

/** CIE L*a*b*, to tell two series apart by the distance between them. */
function lab([r, g, b]: Rgba): [number, number, number] {
  const lin = (c: number) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4)
  const [R, G, B] = [lin(r), lin(g), lin(b)]
  const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047
  const Y = 0.2126 * R + 0.7152 * G + 0.0722 * B
  const Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))]
}

const distance = (a: Rgba, b: Rgba) => Math.hypot(...(lab(a).map((v, i) => v - lab(b)[i]!) as [number, number, number]))

export function check(): { failures: string[]; count: number } {
  const tokens = readTokens()
  const failures: string[] = []
  let count = 0
  for (const theme of ['light', 'dark'] as const) {
    const get = (name: string): Rgba => {
      const parsed = parseColor(tokens[theme][name] ?? '')
      if (!parsed) throw new Error(`${theme}: ${name} is not a colour`)
      return parsed
    }
    const card = get('--card')
    for (const name of [...SERIES, ...NEUTRAL_SERIES]) {
      count++
      const ratio = contrast(get(name), card)
      if (ratio < 3) failures.push(`${theme}: ${name} is ${ratio.toFixed(2)}:1 on the panel, needs 3:1`)
    }
    for (const name of SERIES) {
      count++
      const { h, s } = hsl(get(name))
      if (s > 0.15 && (h < 160 || h > 300))
        failures.push(`${theme}: ${name} has hue ${Math.round(h)}°, which is warm; series are cool`)
    }
    for (const name of NEUTRAL_SERIES) {
      count++
      if (hsl(get(name)).s > 0.2) failures.push(`${theme}: ${name} should be a navy-tinted neutral`)
    }
    const all = [...SERIES, ...NEUTRAL_SERIES]
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) {
        count++
        const d = distance(get(all[i]!), get(all[j]!))
        if (d < MIN_DISTANCE)
          failures.push(`${theme}: ${all[i]} and ${all[j]} are only ${d.toFixed(1)} apart in Lab; they look alike`)
      }
    count++
    if (tokens[theme]['--tq-series-1'] !== tokens[theme]['--primary'])
      failures.push(`${theme}: series 1 must be the accent`)
    count++
    const { h } = hsl(get('--tq-threshold'))
    if (h > 20 && h < 340)
      failures.push(`${theme}: the threshold line should be critical red, not hue ${Math.round(h)}°`)
  }
  return { failures, count }
}

if (import.meta.main) {
  const { failures, count } = check()
  if (failures.length > 0) {
    console.error(`palette: ${failures.length} problem(s)\n${failures.map((f) => `  ${f}`).join('\n')}`)
    process.exit(1)
  }
  console.log(`palette: ${count} checks pass`)
}
