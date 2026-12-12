import { createRequire } from 'node:module'
import { join } from 'node:path'

/**
 * `@expo/fingerprint` spawns its config loader as `node <dir>/ExpoConfigLoader.js`, next to its own file, so a bundled
 * copy of the library needs the loader beside it. This builds it from the library's own `build/ExpoConfigLoader.js`
 * as CommonJS for Node, with its dependencies bundled, and returns the path it wrote.
 */
export async function buildExpoConfigLoader(outdir: string): Promise<string> {
  const entry = createRequire(import.meta.url).resolve('@expo/fingerprint/build/ExpoConfigLoader.js')
  const result = await Bun.build({
    entrypoints: [entry],
    outdir,
    naming: 'ExpoConfigLoader.js',
    target: 'node',
    format: 'cjs',
    minify: true,
  })
  if (!result.success) throw new Error(`ExpoConfigLoader.js: ${result.logs.map(String).join('\n')}`)
  return join(outdir, 'ExpoConfigLoader.js')
}
