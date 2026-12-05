/**
 * The console's brand tokens must equal the docs site's, in both themes (docs/designs/dashboard.md, Tokens).
 * It reads :root and .dark in apps/docs/app/global.css, and .site and .dark .site in
 * apps/docs/components/site/site.module.css, and compares them with src/styles/tokens.css by the mapping below.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseColor, propertiesFor, readTokens, REPO, ROOT } from './lib/css'

/** console token → [global.css name, site.module.css name]; null where the docs have no equivalent. */
export const MAPPING: [string, string | null, string | null][] = [
  ['--background', '--color-fd-background', '--bg'],
  ['--card', '--color-fd-card', '--card'],
  ['--muted', '--color-fd-muted', '--strip'],
  ['--border', '--color-fd-border', '--rule'],
  ['--foreground', '--color-fd-foreground', '--fg'],
  ['--muted-foreground', '--color-fd-muted-foreground', '--muted'],
  ['--primary', '--color-fd-primary', '--accent'],
  ['--primary-foreground', '--color-fd-primary-foreground', '--spark-fg'],
  ['--tq-hatch', null, '--slant'],
  ['--tq-series-store', null, '--tok-dim'],
]

const same = (a: string, b: string): boolean => {
  const x = parseColor(a)
  const y = parseColor(b)
  return x && y ? x.every((n, i) => Math.abs(n - y[i]!) < 0.005) : a.toLowerCase() === b.toLowerCase()
}

export function check(): string[] {
  const docs = join(REPO, 'apps/docs')
  const globalCss = readFileSync(join(docs, 'app/global.css'), 'utf8')
  const siteCss = readFileSync(join(docs, 'components/site/site.module.css'), 'utf8')
  const tokens = readTokens()
  const sources = {
    light: { global: propertiesFor(globalCss, ':root'), site: propertiesFor(siteCss, '.site') },
    // The docs' dark block lists only what differs, so dark is light overlaid with it, as in the browser.
    dark: {
      global: { ...propertiesFor(globalCss, ':root'), ...propertiesFor(globalCss, '.dark') },
      site: { ...propertiesFor(siteCss, '.site'), ...propertiesFor(siteCss, '.dark .site') },
    },
  }
  const problems: string[] = []
  for (const theme of ['light', 'dark'] as const) {
    for (const [name, globalName, siteName] of MAPPING) {
      const mine = tokens[theme][name]
      if (mine === undefined) {
        problems.push(`${theme}: ${name} is not in tokens.css`)
        continue
      }
      for (const [file, key, theirs] of [
        ['global.css', 'global', globalName],
        ['site.module.css', 'site', siteName],
      ] as const) {
        if (theirs === null) continue
        const value = sources[theme][key][theirs]
        if (value === undefined) problems.push(`${theme}: ${theirs} is not in ${file}`)
        else if (!same(mine, value)) problems.push(`${theme}: ${name} is ${mine} but ${file} ${theirs} is ${value}`)
      }
    }
  }

  // The theme script runs before the CSS loads, so it repeats the key and the two page colours.
  const script = readFileSync(join(ROOT, 'theme-init.js'), 'utf8')
  const theme = readFileSync(join(ROOT, 'src/lib/theme.ts'), 'utf8')
  const key = /THEME_KEY = '([^']+)'/.exec(theme)?.[1]
  if (!key || !script.includes(`getItem('${key}')`))
    problems.push(`theme-init.js does not read the key ${key} from src/lib/theme.ts`)
  const hexes = [...script.matchAll(/'(#[0-9a-fA-F]{6})'/g)].map((m) => m[1]!)
  const [dark, light] = [hexes[0], hexes[1]]
  if (!dark || !same(dark, tokens.dark['--background'] ?? ''))
    problems.push(`theme-init.js dark colour ${dark} is not --background in dark`)
  if (!light || !same(light, tokens.light['--background'] ?? ''))
    problems.push(`theme-init.js light colour ${light} is not --background in light`)
  return problems
}

if (import.meta.main) {
  const problems = check()
  if (problems.length > 0) {
    console.error(`check-tokens: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}`)
    process.exit(1)
  }
  console.log(`check-tokens: ${MAPPING.length * 2} brand tokens match the docs in both themes`)
}
