/**
 * Recomputes the contrast of every pair in the colour tables (docs/designs/dashboard.md, Tokens → Colour and State
 * colours) from src/styles/tokens.css, in both themes. Text must reach 4.5:1. Icons, lines, control borders and focus
 * rings must reach 3:1. Disabled text is exempt, as WCAG exempts inactive controls.
 */
import { contrast, over, parseColor, readTokens, type Rgba } from './lib/css'

type Pair = { fg: string; bg: string; min: number; note: string }

const TEXT = 4.5
const GRAPHIC = 3
const STATES = ['good', 'warn', 'crit', 'info', 'neutral'] as const

export function pairs(): Pair[] {
  const list: Pair[] = []
  const text = (fg: string, bgs: string[], note: string) => {
    for (const bg of bgs) list.push({ fg, bg, min: TEXT, note })
  }
  const graphic = (fg: string, bgs: string[], note: string) => {
    for (const bg of bgs) list.push({ fg, bg, min: GRAPHIC, note })
  }
  const pages = ['--background', '--card', '--popover']
  text('--foreground', [...pages, '--muted', '--accent', '--tq-selected', '--tq-track', '--tq-hover-raised'], 'text')
  text('--muted-foreground', [...pages, '--muted', '--accent'], 'muted text')
  text('--tq-subtle', ['--card', '--popover'], 'subtle text, on surface and raised only')
  text('--tq-chart-axis', ['--card', '--popover'], 'chart axis text')
  text('--primary', ['--background', '--card'], 'accent as text')
  text('--tq-link', ['--background', '--card', '--popover'], 'link')
  text('--primary-foreground', ['--primary'], 'on accent')
  text('--destructive-foreground', ['--destructive'], 'on danger solid')
  text('--tq-tip-fg', ['--tq-tip-bg'], 'tooltip')
  for (const s of STATES) {
    text(`--tq-${s}-text`, [`--tq-${s}-tint`], `${s} badge and banner text`)
    graphic(`--tq-${s}-icon`, [`--tq-${s}-tint`], `${s} icon`)
  }
  text('--tq-crit-text', ['--card', '--popover'], 'critical message text')
  text('--tq-warn-text', ['--card', '--popover'], 'warning text')
  text('--tq-good-text', ['--card', '--popover'], 'good text')
  for (const n of [1, 2, 3, 4, 5]) text('--tq-ini-fg', [`--tq-ini-${n}`], 'initials')
  graphic('--input', ['--popover'], 'control border')
  graphic('--ring', ['--background', '--card', '--popover'], 'focus ring')
  graphic('--tq-threshold', ['--card'], 'threshold line')
  graphic('--tq-crit-icon', ['--card', '--popover'], 'critical icon and border')
  return list
}

export function check(): { failures: string[]; count: number } {
  const tokens = readTokens()
  const failures: string[] = []
  let count = 0
  for (const theme of ['light', 'dark'] as const) {
    const colour = (name: string): Rgba => {
      const value = tokens[theme][name]
      const parsed = value === undefined ? null : parseColor(value)
      if (!parsed)
        throw new Error(`${theme}: ${name} is ${value ?? 'missing'}, which is not a colour contrast.ts can read`)
      return parsed
    }
    for (const { fg, bg, min, note } of pairs()) {
      count++
      const back = colour(bg)
      const ratio = contrast(over(colour(fg), back), back)
      if (ratio < min) failures.push(`${theme}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1, needs ${min}:1 (${note})`)
    }
  }
  return { failures, count }
}

if (import.meta.main) {
  const { failures, count } = check()
  if (failures.length > 0) {
    console.error(`contrast: ${failures.length} of ${count} pairs fail\n${failures.map((f) => `  ${f}`).join('\n')}`)
    process.exit(1)
  }
  console.log(`contrast: all ${count} pairs pass`)
}
