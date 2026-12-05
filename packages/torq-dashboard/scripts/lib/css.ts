import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const ROOT = join(import.meta.dir, '../..')
export const REPO = join(ROOT, '../..')
export const TOKENS = join(ROOT, 'src/styles/tokens.css')

/** Removes block comments. None of the stylesheets here has a comment marker inside a string. */
export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

export type Rule = { selectors: string[]; body: string }

/** The style rules of a stylesheet, looking through @layer and @supports but not @keyframes, @font-face or @media (a media query changes a value; it does not define one). */
export function rules(css: string): Rule[] {
  const out: Rule[] = []
  const walk = (text: string) => {
    let head = ''
    let i = 0
    while (i < text.length) {
      const char = text[i]!
      if (char === '{') {
        let depth = 1
        let j = i + 1
        while (j < text.length && depth > 0) {
          if (text[j] === '{') depth++
          else if (text[j] === '}') depth--
          j++
        }
        const body = text.slice(i + 1, j - 1)
        const selector = head.trim()
        if (selector.startsWith('@')) {
          if (!/^@(font-face|keyframes|property|media)/.test(selector)) walk(body)
        } else {
          const selectors = selector
            .split(',')
            .map((s) =>
              s
                .replace(/:global\(([^)]*)\)/g, '$1')
                .replace(/\s+/g, ' ')
                .trim(),
            )
            .filter(Boolean)
          out.push({ selectors, body })
        }
        head = ''
        i = j
        continue
      }
      if (char === ';' || char === '}') head = ''
      else head += char
      i++
    }
  }
  walk(stripComments(css))
  return out
}

/** The `--name: value` declarations in a rule body. */
export function declarations(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
    out[match[1]!] = match[2]!.replace(/\s+/g, ' ').trim()
  return out
}

/** Custom properties declared by the rules whose selector list includes `selector`, later rules winning. */
export function propertiesFor(css: string, selector: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rule of rules(css)) if (rule.selectors.includes(selector)) Object.assign(out, declarations(rule.body))
  return out
}

/** Light is `:root`. Dark is light overlaid with `[data-theme='dark']`. */
export function readTokens(file = TOKENS): { light: Record<string, string>; dark: Record<string, string> } {
  const css = readFileSync(file, 'utf8')
  const light = propertiesFor(css, ':root')
  const dark = { ...light, ...propertiesFor(css, "[data-theme='dark']") }
  return { light, dark }
}

// ---- Colours ----

export type Rgba = [number, number, number, number]

/** Parses `#rgb`, `#rrggbb`, `rgb(r g b / a)` and `rgba(r, g, b, a)`. Returns null for anything else. */
export function parseColor(value: string): Rgba | null {
  const v = value.trim().toLowerCase()
  let m = /^#([0-9a-f]{3})$/.exec(v)
  if (m) {
    const [r, g, b] = m[1]!.split('').map((c) => parseInt(c + c, 16))
    return [r!, g!, b!, 1]
  }
  m = /^#([0-9a-f]{6})$/.exec(v)
  if (m) {
    const n = parseInt(m[1]!, 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1]
  }
  m = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*\.?\d+%?))?\s*\)$/.exec(v)
  if (m) {
    const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
    return [Number(m[1]), Number(m[2]), Number(m[3]), a]
  }
  return null
}

function channel(c: number): number {
  const s = c / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

export function luminance([r, g, b]: Rgba): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** WCAG contrast ratio of two opaque colours. */
export function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

/** Composites a translucent colour over an opaque one. */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3]
  return [0, 1, 2].map((i) => Math.round(top[i]! * a + bottom[i]! * (1 - a))).concat(1) as Rgba
}
