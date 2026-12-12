// Runs in a child `bun` process started by split.ts, with the working directory the native build uses.
// Usage: bun split-child.ts '<json>'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { locateChunks, MapError, type RecordedChunk } from './maps'

interface ChildInput {
  bundlerDir: string
  entry: string
  platform: 'ios' | 'android'
  reactCompiler: boolean
  assetsDir: string
  outFile: string
  /** Get the app chunk's source map out of NitroUI's split (error-reports.md, E1). */
  captureMaps: boolean
  /** The app root, absolute. */
  appRoot: string
  /** `app.json`'s `entry`, relative to the app root. */
  appEntry: string
}

const input = JSON.parse(process.argv[2] ?? '') as ChildInput
const splitFile = join(input.bundlerDir, 'src/staticFramework.ts')
const mapFile = join(dirname(input.outFile), 'app.map.json')

/** The one place the split's own source is changed: its import of Rolldown goes through a wrapper that records chunks. */
const IMPORT = "from 'rolldown'"
let mapError: string | null = null
if (input.captureMaps) {
  const source = await readFile(splitFile, 'utf8')
  if (source.split(IMPORT).length !== 2) {
    mapError = "NitroUI's split changed"
  } else {
    // The wrapper re-exports the real Rolldown and calls its `build` with `sourcemap: 'hidden'` (no comment is added to
    // the code), keeping each chunk. It is imported by absolute path: a relative one does not resolve (measured).
    const rolldown = createRequire(splitFile).resolve('rolldown')
    const wrapper = join(dirname(input.outFile), 'rolldown-capture.mjs')
    await writeFile(
      wrapper,
      `import { build as realBuild } from ${JSON.stringify(rolldown)}
export * from ${JSON.stringify(rolldown)}
globalThis.__torqChunks = []
export async function build(options) {
  const result = await realBuild({ ...options, output: { ...options.output, sourcemap: 'hidden' } })
  for (const chunk of result.output) {
    if (chunk.type !== 'chunk') continue
    globalThis.__torqChunks.push({ fileName: chunk.fileName, code: chunk.code, map: chunk.map ? JSON.parse(chunk.map.toString()) : null })
  }
  return result
}
`,
    )
    // `onResolve` does not fire for this bare import (measured), so the file's text is changed as it loads.
    Bun.plugin({
      name: 'torq-capture-maps',
      setup(build) {
        build.onLoad({ filter: /\/src\/staticFramework\.ts$/ }, async (args) => ({
          contents: (await readFile(args.path, 'utf8')).replace(IMPORT, `from ${JSON.stringify(wrapper)}`),
          loader: 'ts',
        }))
      },
    })
  }
}

// NitroUI's own, unexported split function: the output matches what the native build compiles.
const { splitStaticFramework } = (await import(splitFile)) as {
  splitStaticFramework: (entry: string, options: object) => Promise<{ framework: string; app: string }>
}
const split = await splitStaticFramework(input.entry, {
  mode: 'production',
  platform: input.platform,
  reactCompiler: input.reactCompiler,
  ...(input.platform === 'ios' ? { assetCatalog: input.assetsDir } : { androidAssetsDirectory: input.assetsDir }),
})
await writeFile(input.outFile, split.app)

if (input.captureMaps) {
  let answer: object
  try {
    if (mapError !== null) throw new MapError(mapError)
    const chunks = (globalThis as { __torqChunks?: RecordedChunk[] }).__torqChunks ?? []
    // Rolldown resolves against the real working directory, so the app root must be a real path too.
    answer = locateChunks(split.app, chunks, {
      buildCwd: process.cwd(),
      appRoot: await realpath(input.appRoot),
      appEntry: input.appEntry,
    })
  } catch (error) {
    answer = { mapError: error instanceof MapError ? error.reason : `the map could not be built: ${String(error)}` }
  }
  await writeFile(mapFile, JSON.stringify(answer))
}
