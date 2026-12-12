// Regenerates the fixtures in this folder from a real run of Hermes. Run by hand, on macOS, like the native vectors:
//
//   bun packages/torq-cli/test/fixtures/maps/generate.ts      # only when the app string should change
//   bun packages/torq-protocol/test/fixtures/symbolicate/generate.ts
//
// It needs network access to the npm registry. The app string and its index map come from the maps fixtures, which
// are the same `create-nitro-ui@0.3.0` app with `src/cart.ts`. NitroUI's own `hermesc` makes bytecode version 100, and
// no Hermes VM for it was available, so this runs the code on React Native 0.81.5's `hermesc` and `hermes` (bytecode
// version 96) instead. The script:
//
//   1. runs `npm pack react-native@0.81.5` in a temporary folder and unpacks `sdks/hermesc/osx-bin` from it;
//   2. turns each `async ` before `() =>` into six spaces (v96 has no async functions; every position stays);
//   3. puts a stub for the native framework on line 1, in front of the banner, so the app still starts on line 6 of
//      `main.js` and the app crashes when it starts;
//   4. compiles `main.js` with `hermesc -O -g0 -emit-binary -output-source-map` (NitroUI's flags without the two `-X`
//      ones that v96 lacks) and runs `hermes -b main.hbc`, which prints the stack of the uncaught error;
//   5. composes the app's map with hermesc's map, with the CLI's `composeMap`.
//
// It writes:
//
//   composed.map.json   the composed map, uncompressed, with `x_torq` and `x_hermes_function_offsets`
//   stack-v96.txt       what the VM printed
//   expected.json       each frame of that stack: its offset, its function and the source position it must give
//
// Nothing outside this folder is written, and the temporary folder is deleted. The files hold no absolute paths.
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import { parseStack } from '../../../src/symbolicate'

const HERE = import.meta.dir
const MAPS = join(HERE, '../../../../torq-cli/test/fixtures/maps')
const RN_VERSION = '0.81.5'
const RELEASE_ID = '00000000-0000-7000-8000-000000000000'

/**
 * The positions the frames must give, by the function's name and which of its frames it is (`anonymous#1` is the first
 * `anonymous` in the stack): 1-based line and column, as the CLI prints them. A frame not listed is the stub's and has no
 * source position. `init_src$1` is bundler glue: its function starts after the nearest earlier mapping, which is
 * `src/cart.ts:13:2`; the function-start check must say null.
 */
const WANTED: Record<string, { source: string; line: number; column: number } | null> = {
  'subtotal#1': { source: 'src/cart.ts', line: 7, column: 37 },
  'checkout#1': { source: 'src/cart.ts', line: 12, column: 17 },
  'anonymous#1': { source: 'src/index.tsx', line: 5, column: 62 },
  'init_src$1#1': null,
}

async function run(cmd: string[], cwd: string): Promise<{ stdout: string; stderr: string; exit: number }> {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exit }
}

async function must(cmd: string[], cwd: string): Promise<string> {
  const result = await run(cmd, cwd)
  if (result.exit !== 0) throw new Error(`${cmd.join(' ')} failed (exit ${result.exit}):\n${result.stderr}`)
  return result.stdout
}

if (process.platform !== 'darwin') throw new Error('this script uses the macOS compilers of react-native')

const work = await mkdtemp(join(tmpdir(), 'torq-symbolicate-fixture-'))
try {
  await must(['npm', 'pack', `react-native@${RN_VERSION}`, '--silent'], work)
  await must(['tar', 'xzf', `react-native-${RN_VERSION}.tgz`, 'package/sdks/hermesc/osx-bin'], work)
  const bin = join(work, 'package/sdks/hermesc/osx-bin')
  const version = (await run([join(bin, 'hermesc'), '-version'], work)).stdout
  if (!/HBC bytecode version: 96/.test(version)) throw new Error(`expected bytecode version 96:\n${version}`)

  const app = (await readFile(join(MAPS, 'app.js'), 'utf8')).replace(/\basync (?=\(\) =>)/g, '      ')
  const appMap = JSON.parse(await readFile(join(MAPS, 'app.map.json'), 'utf8'))
  const frameworkId = /framework\?\.id !== "([0-9a-f]{64})"/.exec(app)?.[1]
  if (!frameworkId) throw new Error('the app string has no framework id check')

  // The stub is the framework: it runs each module factory, answers every other import with a proxy, and sets the flag
  // that makes the app call `checkout([])`. It is on line 1 with the banner, so it moves no line of the app.
  const stub = `globalThis.__spikeCrash=true;var P=new Proxy(function(){},{get:function(t,k){return k==="__esModule"?false:(typeof k==="symbol"?undefined:P)},apply:function(){return P},construct:function(){return P}});globalThis.__nitroUIFramework={id:"${frameworkId}",start:function(f,e){var c={};function r(n){if(c[n])return c[n].exports;var fac=f[n];if(fac===undefined)return n.indexOf("rolldown-runtime")>=0?{__esmMin:function(fn,res){return function(){if(fn){res=fn(fn=0)}return res}},__commonJSMin:function(cb,mod){return function(){if(!mod){mod={exports:{}};cb(mod.exports,mod,mod.exports)}return mod.exports}}}:P;var m={exports:{}};c[n]=m;fac(r,m,m.exports);return m.exports}return r(e)}};`
  await writeFile(join(work, 'main.js'), `${stub}globalThis.__torqUpdateId="${RELEASE_ID}";\n${app}`)
  await must(
    [join(bin, 'hermesc'), '-O', '-g0', '-emit-binary', '-output-source-map', '-out', 'main.hbc', 'main.js'],
    work,
  )
  const hbc = new Uint8Array(await readFile(join(work, 'main.hbc')))
  const hermesMap = await readFile(join(work, 'main.hbc.map'), 'utf8')

  // The VM prints the uncaught error to standard error and exits with a failure, so this does not use `must`.
  const vm = await run([join(bin, 'hermes'), '-b', 'main.hbc'], work)
  const stack = (vm.stderr + vm.stdout).trim()
  if (!/at subtotal \(address at main\.hbc:1:\d+\)/.test(stack))
    throw new Error(`the VM did not throw as expected:\n${stack}`)
  if (stack.includes(work) || /\/Users\/|\/private\//.test(stack))
    throw new Error('the stack holds a path of this machine')

  const { composeMap } = (await import(new URL('../../../../torq-cli/src/bundle/maps.ts', import.meta.url).href)) as {
    composeMap: (map: unknown, hermes: string, options: Record<string, unknown>) => Uint8Array<ArrayBuffer>
  }
  const gzip = composeMap(appMap, hermesMap, {
    bannerLines: 1,
    releaseId: RELEASE_ID,
    platform: 'android',
    bundleSha256: createHash('sha256').update(hbc).digest('hex'),
  })
  const composedText = new TextDecoder().decode(Bun.gunzipSync(gzip))
  const composed = JSON.parse(composedText) as { sources: string[] }

  // Each frame, checked against trace-mapping itself (0-based column), not against `symbolicate`.
  const trace = new TraceMap(composedText)
  const seen = new Map<string, number>()
  const frames = parseStack(stack)
    .map((line) => {
      if (line.offset === undefined) return null
      const function_ = /\bat (\S+) \(address/.exec(line.text)?.[1] ?? ''
      const nth = (seen.get(function_) ?? 0) + 1
      seen.set(function_, nth)
      const raw = originalPositionFor(trace, { line: 1, column: line.offset })
      return { name: `${function_}#${nth}`, offset: line.offset, raw }
    })
    .filter((frame) => frame !== null)
  const expected: { name: string; offset: number; position: (typeof WANTED)[string] }[] = []
  for (const { name, offset, raw } of frames) {
    const position = name in WANTED ? (WANTED[name] as (typeof WANTED)[string]) : null
    if (position !== null) {
      const same = raw.source === position.source && raw.line === position.line && raw.column === position.column - 1
      if (!same)
        throw new Error(`${name} at ${offset} gives ${JSON.stringify(raw)}, wanted ${JSON.stringify(position)}`)
    }
    if (!(name in WANTED) && raw.source !== null) throw new Error(`${name} at ${offset} has a position`)
    if (name === 'init_src$1#1' && raw.source !== 'src/cart.ts')
      throw new Error('the glue frame no longer follows the cart')
    expected.push({ name, offset, position })
  }
  for (const name of Object.keys(WANTED)) {
    if (!expected.some((frame) => frame.name === name)) throw new Error(`the stack has no frame ${name}`)
  }

  await writeFile(join(HERE, 'composed.map.json'), `${composedText}\n`)
  await writeFile(join(HERE, 'stack-v96.txt'), `${stack}\n`)
  await writeFile(
    join(HERE, 'expected.json'),
    `${JSON.stringify(
      {
        note: 'Positions are 1-based, as `torq symbolicate` prints them; `null` is "no source position". `init_src$1` is bundler glue whose nearest earlier mapping is src/cart.ts:13:2.',
        releaseId: RELEASE_ID,
        sources: composed.sources,
        frames: expected,
      },
      null,
      2,
    )}\n`,
  )
  console.log(`wrote 3 files; ${expected.map((f) => `${f.name} at ${f.offset}`).join(', ')}`)
  console.log(`composed map ${gzip.byteLength} bytes (gzip)`)
} finally {
  await rm(work, { recursive: true, force: true })
}
