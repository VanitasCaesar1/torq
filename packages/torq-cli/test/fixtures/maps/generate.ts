// Regenerates the fixtures in this folder from a real NitroUI app. Run by hand, like the native vectors:
//
//   bun packages/torq-cli/test/fixtures/maps/generate.ts
//
// It needs network access to the npm registry. It scaffolds `create-nitro-ui@0.3.0` in a temporary folder, adds the one
// module with a known throw, builds the Android app string with Torq's own split (map capture on), compiles
// `main.js` with the app's pinned `hermesc`, with and without `-output-source-map`, and writes:
//
//   app.js          the app string (what `splitStaticFramework` returns as `app`)
//   app.map.json    its index map, as the split child writes it (sources relative to the app root)
//   main.hbc.map    hermesc's map for `main.js` = the banner line + the app string
//   expected.json   the release id the banner holds, and the bytecode offsets of the known source positions
//
// Nothing outside this folder is written, and the temporary app is deleted. The files hold no absolute paths.
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eachMapping, TraceMap } from '@jridgewell/trace-mapping'
import { buildCwd } from '../../../src/bundle/build'
import { compileBytecode, findHermesc } from '../../../src/bundle/hermes'
import { composeMap } from '../../../src/bundle/maps'
import { resolveNitroUI } from '../../../src/bundle/resolve'
import { splitInChild } from '../../../src/bundle/split'
import { readAppJson } from '../../../src/config'

const HERE = import.meta.dir
const NITRO_UI_VERSION = '0.3.0'
/** The release id in the banner line; a fixed one keeps `main.hbc.map` the same on every run. */
const RELEASE_ID = '00000000-0000-7000-8000-000000000000'

// `subtotal` throws on line 7, and `checkout` calls it on line 12.
const CART = `export type Item = { price: number; qty: number }

/** Adds up a cart. An empty cart is a bug in the caller. */
export function subtotal(items: Item[]): number {
  // The check comes first, so the error points
  // at the caller's cart and not at the sum.
  if (items.length === 0) throw new Error('empty cart')
  return items.reduce((sum, item) => sum + item.price * item.qty, 0)
}

export function checkout(items: Item[]): string {
  const total = subtotal(items)
  return \`total \${total}\`
}
`

// The crash line is line 5.
const INDEX = `import { registerApp } from 'nitro-ui-renderer'
import { App } from './App'
import { checkout } from './cart'

if ((globalThis as { __spikeCrash?: boolean }).__spikeCrash) checkout([])
registerApp(App)
`

/**
 * The source positions `expected.json` records an offset for: 1-based line, 0-based column (trace-mapping's own). A
 * target with no column takes the first mapping on its line. `-O` inlines `checkout` and `subtotal`, so only the throw
 * (and the line that calls `checkout`) have bytecode.
 */
const TARGETS: { name: string; source: string; line: number; column?: number }[] = [
  { name: 'throw', source: 'src/cart.ts', line: 7, column: 36 },
  { name: 'crash line', source: 'src/index.tsx', line: 5 },
]

async function run(cmd: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exit !== 0) throw new Error(`${cmd.join(' ')} failed (exit ${exit}):\n${stderr || stdout}`)
}

const work = await realpath(await mkdtemp(join(tmpdir(), 'torq-maps-fixture-')))
try {
  await run(['bunx', `create-nitro-ui@${NITRO_UI_VERSION}`, 'app'], work)
  const root = join(work, 'app')
  await writeFile(join(root, 'src/cart.ts'), CART)
  await writeFile(join(root, 'src/index.tsx'), INDEX)

  const nitro = await resolveNitroUI(root)
  const app = await readAppJson(root)
  const request = {
    bundlerDir: nitro.bundlerDir,
    entry: join(root, app.entry),
    platform: 'android' as const,
    reactCompiler: app.reactCompiler,
    cwd: buildCwd(root, app, 'android'),
    appRoot: root,
    appEntry: app.entry,
  }
  const captured = await splitInChild({ ...request, captureMaps: true })
  const plain = await splitInChild({ ...request, captureMaps: false })
  if (captured.app !== plain.app) throw new Error('capture changed the app string')
  if (!captured.appMap) throw new Error(`no map: ${captured.mapError}`)

  const main = `globalThis.__torqUpdateId="${RELEASE_ID}";\n${captured.app}`
  const hermesc = findHermesc(nitro.hermesDir)
  const withMap = await compileBytecode(hermesc, main, { sourceMap: true })
  const without = await compileBytecode(hermesc, main, { sourceMap: false })
  if (Buffer.compare(withMap.bytecode, without.bytecode) !== 0)
    throw new Error('-output-source-map changed the bytecode')
  const hermesMap = withMap.map as string

  // The offsets of the known positions, found by walking the composed map (the test reads them back the same way).
  const gzip = composeMap(captured.appMap, hermesMap, {
    bannerLines: 1,
    releaseId: RELEASE_ID,
    platform: 'android',
    bundleSha256: 'f'.repeat(64),
  })
  const composed = new TraceMap(new TextDecoder().decode(Bun.gunzipSync(gzip)))
  const cases: { name: string; source: string; line: number; column: number; offset: number }[] = []
  for (const target of TARGETS) {
    const found: { offset: number; column: number }[] = []
    eachMapping(composed, (m) => {
      if (found.length > 0 || m.source !== target.source || m.originalLine !== target.line) return
      if (target.column === undefined || m.originalColumn === target.column)
        found.push({ offset: m.generatedColumn, column: m.originalColumn })
    })
    if (found[0]) cases.push({ name: target.name, source: target.source, line: target.line, ...found[0] })
  }
  if (!cases.some((c) => c.name === 'throw')) throw new Error('the throw site has no offset in the composed map')

  const out = (name: string) => join(HERE, name)
  await writeFile(out('app.js'), captured.app)
  await writeFile(out('app.map.json'), `${JSON.stringify(captured.appMap)}\n`)
  await writeFile(out('main.hbc.map'), hermesMap)
  await writeFile(
    out('expected.json'),
    `${JSON.stringify(
      {
        note: 'Offsets are hermesc columns on line 1; `line` is 1-based and `column` 0-based, as trace-mapping gives them.',
        releaseId: RELEASE_ID,
        platform: 'android',
        bannerLines: 1,
        appSectionLine: captured.appMap.sections.map((s) => s.offset.line),
        cases,
      },
      null,
      2,
    )}\n`,
  )
  console.log(`wrote 4 files; ${cases.map((c) => `${c.name} at ${c.offset}`).join(', ')}`)
  console.log(`app string ${captured.app.length} characters, composed map ${gzip.byteLength} bytes (gzip)`)
} finally {
  await rm(work, { recursive: true, force: true })
}
