/**
 * The console's style rules (docs/designs/dashboard.md, Checking the design → Style rules).
 *
 * Stylesheets (src/**\/*.css, read with PostCSS). Outside tokens.css: no colour literal (hex, rgb(), hsl(), oklch(),
 * color-mix(), named colours), no duration, and no timing function except var(--ease-enter), var(--ease-exit) and
 * var(--ease-fade), with `linear` allowed on the spinner only. Everywhere: transitions and keyframes change only
 * transform and opacity, and font-weight is 400, 500 or 600.
 *
 * Sources (src/**\/*.{ts,tsx}): no arbitrary Tailwind colour classes (`bg-[#...]`), no `uppercase`, `tracking-wide`,
 * `transition-all`, `shadow-xs` or `ring-[3px]`, no colour literals, and no numeric timings, in every file except the
 * generated src/motion.generated.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import postcss, { type AtRule, type Declaration } from 'postcss'
import { ROOT } from './lib/css'

export type Problem = { file: string; line: number; message: string }

const NAMED_COLOURS = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood ' +
    'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray ' +
    'darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
    'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue ' +
    'firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew ' +
    'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
    'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray ' +
    'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue ' +
    'mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred ' +
    'midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
    'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple ' +
    'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue ' +
    'slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
    'whitesmoke yellow yellowgreen'
  ).split(' '),
)

const COLOUR_FUNCTION = /\b(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\(/i
const HEX = /(^|[^\w&-])#[0-9a-f]{3,8}\b/i
const DURATION = /(^|[^\w.-])\d*\.?\d+m?s\b/
const TIMING_WORD = /\b(ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)\b(?!-)/g
const ALLOWED_EASE = /^var\(--ease-(enter|exit|fade)\)$/
const MOTION_PROPERTIES = new Set(['transform', 'opacity', 'none'])

/** The value without url(), strings and var() names, so words inside them aren't mistaken for colours. */
function plain(value: string): string {
  return value
    .replace(/url\([^)]*\)/g, '')
    .replace(/(['"]).*?\1/g, '')
    .replace(/var\(\s*--[\w-]+/g, 'var(')
}

export function lintCss(file: string, css: string): Problem[] {
  const problems: Problem[] = []
  const isTokens = file.endsWith('tokens.css')
  const add = (node: { source?: { start?: { line: number } } }, message: string) =>
    problems.push({ file, line: node.source?.start?.line ?? 0, message })
  const root = postcss.parse(css)

  root.walkDecls((decl: Declaration) => {
    const prop = decl.prop.toLowerCase()
    const value = decl.value
    const bare = plain(value)

    // font-weight: only 400, 500 and 600 (and keywords that don't pick another)
    if (prop === 'font-weight' && !/^(400|500|600|normal|inherit|initial|var\(.*\))$/.test(bare.trim())) {
      add(decl, `font-weight ${value} is not 400, 500 or 600`)
    }

    // Transitions and keyframes change only transform and opacity.
    if (prop === 'transition-property' || prop === 'transition') {
      const names = bare
        .split(',')
        .map((part) => part.trim().split(/\s+/)[0] ?? '')
        .filter(Boolean)
      for (const name of names) {
        if (!MOTION_PROPERTIES.has(name) && !/^(var|initial|inherit)/.test(name)) {
          add(decl, `transition on ${name}: only transform and opacity may animate`)
        }
      }
    }
    if (decl.parent?.type === 'rule' && (decl.parent.parent as AtRule | undefined)?.name === 'keyframes') {
      if (!['transform', 'opacity'].includes(prop))
        add(decl, `keyframes change ${prop}: only transform and opacity may animate`)
    }

    if (isTokens) return

    // No colour, duration or curve literals outside tokens.css.
    if (HEX.test(bare) || COLOUR_FUNCTION.test(bare)) add(decl, `colour literal in "${prop}: ${value}"; use a token`)
    if (
      /^(color|background|background-color|border|border-\w+|outline|outline-color|fill|stroke|box-shadow|text-shadow|caret-color|accent-color|scrollbar-color|text-decoration|text-decoration-color)$/.test(
        prop,
      ) ||
      prop.startsWith('--')
    ) {
      for (const word of bare.toLowerCase().split(/[^a-z-]+/)) {
        if (NAMED_COLOURS.has(word)) add(decl, `named colour "${word}" in "${prop}"; use a token`)
      }
    }
    if (DURATION.test(bare)) add(decl, `duration in "${prop}: ${value}"; use a --dur-* token`)
    if (/\bcubic-bezier\(|\bsteps\(/.test(bare))
      add(decl, `timing function in "${prop}: ${value}"; use --ease-enter, --ease-exit or --ease-fade`)
    if (prop.startsWith('transition') || prop.startsWith('animation')) {
      for (const part of value.split(/\s+(?![^(]*\))/)) {
        if (part.startsWith('var(--ease-') && !ALLOWED_EASE.test(part))
          add(decl, `timing function ${part} is not --ease-enter, --ease-exit or --ease-fade`)
      }
      const spinner =
        /spin/.test(value) || /spin/.test((decl.parent as { selector?: string } | undefined)?.selector ?? '')
      for (const match of bare.matchAll(TIMING_WORD)) {
        if (match[1] === 'linear' && spinner) continue
        add(decl, `"${match[1]}" in "${prop}": only the --ease-* tokens, and linear on the spinner`)
      }
    }
  })
  return problems
}

/** Removes comments from TypeScript, keeping line breaks so line numbers still match. */
function stripTsComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:"'`\\])\/\/.*$/gm, '$1')
}

const TS_RULES: [RegExp, string][] = [
  [
    /\b(?:bg|text|border|ring|fill|stroke|outline|shadow|from|to|via|decoration|divide|accent|caret)-\[(?:color:)?(?:#|rgb|hsl|hwb|oklch|oklab|lab|lch|color-mix)/,
    'arbitrary Tailwind colour class; use a token class',
  ],
  [/(?<![\w-])uppercase(?![\w-])/, '`uppercase`: nothing in the console is uppercase'],
  [/\btracking-(wide|wider|widest)\b/, '`tracking-wide`: no tracking utilities beyond the type scale'],
  [/\btransition-all\b/, '`transition-all`: only transform and opacity animate'],
  [/\bshadow-xs\b/, '`shadow-xs`: panels have no shadow'],
  [/\bring-\[3px\]/, '`ring-[3px]`: focus is a 2 px outline'],
  [/\bfont-(thin|extralight|light|bold|extrabold|black)\b/, 'font weights are 400, 500 and 600'],
  [/\brounded-full\b/, '`rounded-full`: badges are 4 px; only Initials are round (use rounded-[…] for them)'],
  [
    /\b(?:ease-(?:in|out|in-out|linear)|ease-\[|duration-\[?\d|delay-\[?\d)/,
    'Tailwind timing class with a literal; use var(--dur-*) and var(--ease-*)',
  ],
  [
    /\bsetTimeout\([^)]*,\s*\d|\bsetInterval\([^)]*,\s*\d/,
    'timer with a numeric delay; read the delay from motion.generated.ts',
  ],
  [
    /\b(?:delayDuration|skipDelayDuration|duration|delay|timeout)\s*[:=]\s*\{?\s*\d/,
    'numeric timing; read it from motion.generated.ts',
  ],
  [/\b\d*\.?\d+ms\b/, 'a millisecond literal; read it from motion.generated.ts'],
  [/cubic-bezier\(/, 'a curve literal; use var(--ease-*)'],
  [/(?:^|[^\w&-])#[0-9a-fA-F]{6}\b|(?:^|[^\w&-])#[0-9a-fA-F]{3}\b(?![\w-])/, 'a colour literal; use a token'],
  [/\b(?:rgb|rgba|hsl|hsla|oklch|oklab)\(/, 'a colour literal; use a token'],
]

export function lintTs(file: string, source: string): Problem[] {
  if (file.endsWith('motion.generated.ts')) return []
  const text = stripTsComments(source)
  const problems: Problem[] = []
  text.split('\n').forEach((line, index) => {
    for (const [pattern, message] of TS_RULES) {
      if (pattern.test(line)) problems.push({ file, line: index + 1, message })
    }
  })
  return problems
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

export function lintAll(root = join(ROOT, 'src')): { problems: Problem[]; files: number } {
  const problems: Problem[] = []
  const files = walk(root).filter((f) => /\.(css|ts|tsx)$/.test(f))
  for (const path of files) {
    const text = readFileSync(path, 'utf8')
    const file = relative(ROOT, path)
    problems.push(...(path.endsWith('.css') ? lintCss(file, text) : lintTs(file, text)))
  }
  return { problems, files: files.length }
}

if (import.meta.main) {
  const { problems, files } = lintAll()
  if (problems.length > 0) {
    console.error(
      `lint-css: ${problems.length} problem(s)\n${problems.map((p) => `  ${p.file}:${p.line}  ${p.message}`).join('\n')}`,
    )
    process.exit(1)
  }
  console.log(`lint-css: ${files} files pass`)
}
