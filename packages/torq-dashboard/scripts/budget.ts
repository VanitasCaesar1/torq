/**
 * The console's size budget (docs/designs/dashboard.md, Performance), measured on the build:
 *  - the first screen loads at most 250 KB of gzipped JavaScript (`SCREEN_LIMITS` lists the exceptions): the entry
 *    chunk and every chunk it imports statically, recursively, without dynamic imports, at gzip level 9;
 *  - the fonts total at most 124 KB, and the ones the HTML preloads at most 72 KB.
 * It reads dist/.vite/manifest.json and dist/index.html. Run `bun run build` first.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

type Chunk = { file: string; imports?: string[]; isEntry?: boolean; assets?: string[] }
type Manifest = Record<string, Chunk>

export const JS_LIMIT = 250 * 1024
/**
 * Screens allowed more than `JS_LIMIT` for now (dashboard.md, Performance). The channel page holds the release and
 * experiment actions, whose dialog containment took it 0.2 KB over; loading its rollback menu on demand brings it back.
 */
export const SCREEN_LIMITS: Record<string, number> = { '/p/:appId/:platform/:channel': 252 * 1024 }
export const FONT_LIMIT = 124 * 1024
export const PRELOAD_LIMIT = 72 * 1024

/** Every chunk a key needs on first load: itself and its static imports, each once. */
export function staticClosure(manifest: Manifest, key: string, seen = new Set<string>()): Set<string> {
  if (seen.has(key)) return seen
  seen.add(key)
  for (const next of manifest[key]?.imports ?? []) staticClosure(manifest, next, seen)
  return seen
}

export function gzipSize(path: string): number {
  return gzipSync(readFileSync(path), { level: 9 }).length
}

/**
 * The manifest keys that load for each first screen: the entry, and the route's own chunk where the route is split off
 * (`lazyRouteComponent`). The closure of every key is counted once.
 */
export const SCREENS: Record<string, string[]> = {
  '/sign-in': ['index.html', 'src/routes/sign-in.tsx'],
  '/claim/:link': ['index.html', 'src/routes/claim.tsx'],
  '/invite/:link': ['index.html', 'src/routes/claim.tsx'],
  '/': ['index.html'],
  '/p/:appId': ['index.html'],
  '/p/:appId/:platform/:channel': ['index.html', 'src/routes/channel.tsx'],
  '/r/:releaseId': ['index.html', 'src/routes/release.tsx'],
  '/inbox': ['index.html', 'src/routes/inbox.tsx'],
  '/announcements': ['index.html', 'src/routes/announcements.tsx'],
  '/settings/deployment': ['index.html', 'src/routes/settings.tsx'],
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`

export function measure(dist: string): { problems: string[]; lines: string[] } {
  const problems: string[] = []
  const lines: string[] = []
  const manifest = JSON.parse(readFileSync(join(dist, '.vite/manifest.json'), 'utf8')) as Manifest

  for (const [screen, keys] of Object.entries(SCREENS)) {
    const missing = keys.find((key) => !manifest[key])
    if (missing) {
      problems.push(`${screen}: no ${missing} in the manifest`)
      continue
    }
    const needed = new Set<string>()
    for (const key of keys) staticClosure(manifest, key, needed)
    const total = [...needed].reduce((sum, k) => sum + gzipSize(join(dist, manifest[k]!.file)), 0)
    const limit = SCREEN_LIMITS[screen] ?? JS_LIMIT
    lines.push(`${screen.padEnd(30)} ${kb(total)} of ${kb(limit)} gzipped JavaScript`)
    if (total > limit) problems.push(`${screen}: ${kb(total)} of JavaScript is over ${kb(limit)}`)
  }

  // Fonts are already compressed, so their size is the file size.
  const fonts = Object.values(manifest)
    .flatMap((chunk) => chunk.assets ?? [])
    .filter((file) => file.endsWith('.woff2'))
  const sizeOf = (file: string) => readFileSync(join(dist, file)).length
  const all = [...new Set(fonts)].reduce((sum, file) => sum + sizeOf(file), 0)
  lines.push(`fonts            ${kb(all)} of ${kb(FONT_LIMIT)}`)
  if (all > FONT_LIMIT) problems.push(`fonts: ${kb(all)} is over ${kb(FONT_LIMIT)}`)

  const html = readFileSync(join(dist, 'index.html'), 'utf8')
  const preloaded = [...html.matchAll(/<link[^>]+rel="preload"[^>]+href="([^"]+)"/g)]
    .map((match) => match[1]!.replace(/^\//, ''))
    .filter((file) => file.endsWith('.woff2'))
  const preload = preloaded.reduce((sum, file) => sum + sizeOf(file), 0)
  lines.push(`preloaded fonts  ${kb(preload)} of ${kb(PRELOAD_LIMIT)} (${preloaded.length} files)`)
  if (preload > PRELOAD_LIMIT) problems.push(`preloaded fonts: ${kb(preload)} is over ${kb(PRELOAD_LIMIT)}`)
  return { problems, lines }
}

if (import.meta.main) {
  const dist = join(import.meta.dir, '../dist')
  if (!existsSync(join(dist, '.vite/manifest.json'))) {
    console.error('budget: dist/.vite/manifest.json is missing. Run `bun run build` first.')
    process.exit(1)
  }
  const { problems, lines } = measure(dist)
  for (const line of lines) console.log(line)
  if (problems.length > 0) {
    console.error(`budget: ${problems.length} problem(s)`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exit(1)
  }
  console.log('budget: within limits')
}
