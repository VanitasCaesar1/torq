// Runs in a child `bun` process started by pin.ts, with the app root as the working directory.
// Usage: bun pin-child.ts '<json>'
// Lists the runtime export names of framework entry points, using NitroUI's own bundler settings
// (so `export * from '#nitro/...'` and the platform inlining resolve as they do in a release build).
import { createRequire } from 'node:module'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

interface ChildInput {
  bundlerDir: string
  root: string
  entry: string
  specifiers: string[]
  outFile: string
}

const input = JSON.parse(process.argv[2] ?? '') as ChildInput
const requireFromBundler = createRequire(join(input.bundlerDir, 'package.json'))
// rolldown is NitroUI's dependency, not ours, so its types are written out for the little this script uses.
interface Options {
  plugins: unknown
  [key: string]: unknown
}
interface ProbePlugin {
  name: string
  resolveId: {
    handler(
      this: { resolve(source: string, importer: string, options: object): Promise<unknown> },
      source: string,
      importer: string | undefined,
      options: object,
    ): Promise<unknown>
  }
  load(id: string): string | null
}
interface BuildResult {
  output: Array<{ type: string; isEntry?: boolean; exports?: string[] }>
}
const { build } = (await import(pathToFileURL(requireFromBundler.resolve('rolldown')).href)) as {
  build: (options: object) => Promise<BuildResult>
}
const { buildOptions } = (await import(join(input.bundlerDir, 'src/buildOptions.ts'))) as {
  buildOptions: (entry: string, options: object) => Options
}

const PROBE = '\0torq-pin-probe:'
const assetsDir = await mkdtemp(join(tmpdir(), 'torq-pin-'))
const names: Record<string, Set<string>> = Object.fromEntries(input.specifiers.map((s) => [s, new Set<string>()]))

for (const platform of ['ios', 'android'] as const) {
  for (const specifier of input.specifiers) {
    const options = buildOptions(input.entry, {
      mode: 'production',
      platform,
      reactCompiler: false,
      ...(platform === 'ios' ? { assetCatalog: assetsDir } : { androidAssetsDirectory: assetsDir }),
    })
    const probe: ProbePlugin = {
      name: 'torq-pin-probe',
      resolveId: {
        async handler(source, importer, resolveOptions) {
          if (source === PROBE) return source
          if (importer === PROBE)
            return this.resolve(source, join(input.root, 'package.json'), { ...resolveOptions, skipSelf: true })
          return null
        },
      },
      load(id) {
        if (id === PROBE) return `export * from ${JSON.stringify(specifier)}`
        return null
      },
    }
    const result = await build({
      ...options,
      input: PROBE,
      plugins: [probe, options.plugins],
      write: false,
      output: { format: 'esm' },
    })
    for (const output of result.output) {
      if (output.type === 'chunk' && output.isEntry)
        for (const name of output.exports ?? []) names[specifier]?.add(name)
    }
  }
}
await writeFile(
  input.outFile,
  JSON.stringify(Object.fromEntries(Object.entries(names).map(([k, v]) => [k, [...v].sort()]))),
)
