/**
 * The console's size budget (docs/designs/dashboard.md, Performance), measured on the build:
 *  - the first screen loads at most 250 KB of gzipped JavaScript: the entry chunk and every chunk it imports
 *    statically, recursively, without dynamic imports, at gzip level 9;
 *  - the fonts total at most 124 KB, and the ones the HTML preloads at most 72 KB.
 * It reads dist/.vite/manifest.json and dist/index.html. Run `bun run build` first.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

type Chunk = { file: string; imports?: string[]; isEntry?: boolean; assets?: string[] }
type Manifest = Record<string, Chunk>

export const JS_LIMIT = 250 * 1024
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
 * The manifest key that loads for each first screen. One entry serves them all until the screens are split by route;
 * each screen then names its own key here.
 */
export const SCREENS: Record<string, string> = {
  '/sign-in': 'index.html',
  '/': 'index.html',
  '/r/:releaseId': 'index.html',
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`

export function measure(dist: string): { problems: string[]; lines: string[] } {
  const problems: string[] = []
  const lines: string[] = []
  const manifest = JSON.parse(readFileSync(join(dist, '.vite/manifest.json'), 'utf8')) as Manifest

  for (const [screen, key] of Object.entries(SCREENS)) {
    if (!manifest[key]) {
      problems.push(`${screen}: no ${key} in the manifest`)
      continue
    }
    const total = [...staticClosure(manifest, key)].reduce((sum, k) => sum + gzipSize(join(dist, manifest[k]!.file)), 0)
    lines.push(`${screen.padEnd(16)} ${kb(total)} of ${kb(JS_LIMIT)} gzipped JavaScript`)
    if (total > JS_LIMIT) problems.push(`${screen}: ${kb(total)} of JavaScript is over ${kb(JS_LIMIT)}`)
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
