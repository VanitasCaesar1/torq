import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { sha256Hex } from 'torq-protocol'
import { buildBundle, buildCwd } from '../src/bundle/build'
import { findPackageDir, isSupportedNitroUIVersion, resolveNitroUI } from '../src/bundle/resolve'
import type { IndexMap } from '../src/bundle/maps'
import { splitInChild } from '../src/bundle/split'
import { FRAMEWORK_ID, sampleAppCode } from './helpers'

const noCapture = { captureMaps: false, appRoot: '/app', appEntry: 'src/index.tsx' }

async function pkg(dir: string, name: string, version: string): Promise<string> {
  const path = join(dir, 'node_modules', name)
  await mkdir(path, { recursive: true })
  await Bun.write(join(path, 'package.json'), JSON.stringify({ name, version }))
  return realpath(path)
}

test('version range', () => {
  for (const v of ['0.3.0', '0.3.9']) expect(isSupportedNitroUIVersion(v)).toBe(true)
  for (const v of ['0.2.1', '0.3.0-beta.1', '0.4.0', '1.3.0', '', 'x']) expect(isSupportedNitroUIVersion(v)).toBe(false)
})

test('NitroUI resolves cliDir from the app, bundlerDir from cliDir, hermesDir from bundlerDir', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-resolve-')))
  const app = join(base, 'app')
  await mkdir(join(app, 'node_modules'), { recursive: true })
  // Isolated layout: each package's real folder sits in its own store entry and sees its
  // dependencies as symlinks beside it.
  const cliDir = await pkg(join(base, 'store/cli'), 'nitro-ui-cli', '0.3.0')
  const bundlerDir = await pkg(join(base, 'store/bundler'), 'nitro-ui-bundler', '0.3.0')
  const hermesDir = await pkg(join(base, 'store/hermes'), 'nitro-hermes', '0.3.0')
  await symlink(bundlerDir, join(base, 'store/cli/node_modules/nitro-ui-bundler'))
  await symlink(hermesDir, join(base, 'store/bundler/node_modules/nitro-hermes'))
  await symlink(cliDir, join(app, 'node_modules/nitro-ui-cli'))

  expect(findPackageDir('nitro-ui-cli', app)).toBe(cliDir)
  expect(await resolveNitroUI(app)).toEqual({ cliDir, bundlerDir, hermesDir, cliVersion: '0.3.0' })
})

test('an unsupported nitro-ui-cli version is refused', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-resolve-')))
  await pkg(base, 'nitro-ui-cli', '0.2.1')
  await pkg(base, 'nitro-ui-bundler', '0.2.1')
  await pkg(base, 'nitro-hermes', '0.2.1')
  await expect(resolveNitroUI(base)).rejects.toThrow(/0\.2\.1 is not supported/)
})

test("the split child runs in the right working directory with NitroUI's options", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-test-')))
  const bundlerDir = join(base, 'bundler')
  await mkdir(join(bundlerDir, 'src'), { recursive: true })
  await Bun.write(
    join(bundlerDir, 'src/staticFramework.ts'),
    `export async function splitStaticFramework(entry, options) {
       return { framework: "", app: JSON.stringify({ cwd: process.cwd(), entry, options }) };
     }`,
  )
  const cwd = join(base, 'ios')
  await mkdir(cwd)
  for (const platform of ['ios', 'android'] as const) {
    const app = JSON.parse(
      (
        await splitInChild({
          bundlerDir,
          entry: '/app/src/index.tsx',
          platform,
          reactCompiler: false,
          cwd,
          ...noCapture,
        })
      ).app,
    ) as { cwd: string; entry: string; options: Record<string, unknown> }
    expect(await realpath(app.cwd)).toBe(cwd)
    expect(app.entry).toBe('/app/src/index.tsx')
    const key = platform === 'ios' ? 'assetCatalog' : 'androidAssetsDirectory'
    expect(app.options).toMatchObject({ mode: 'production', platform, reactCompiler: false })
    expect(typeof app.options[key]).toBe('string')
    expect(app.options[platform === 'ios' ? 'androidAssetsDirectory' : 'assetCatalog']).toBeUndefined()
  }
})

test('a failing split reports its output', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-test-')))
  await expect(
    splitInChild({
      bundlerDir: join(base, 'missing'),
      entry: 'x',
      platform: 'android',
      reactCompiler: true,
      cwd: base,
      ...noCapture,
    }),
  ).rejects.toThrow(/NitroUI split failed for android/)
})

test('buildBundle prepends the update id banner and reads the framework id', async () => {
  let compiled = ''
  const result = await buildBundle(
    {
      root: '/app',
      app: { name: 'A', entry: 'src/main.tsx', reactCompiler: true, iosProject: 'ios/NitroUI.xcodeproj' },
      platform: 'android',
      nitro: { cliDir: '', bundlerDir: '/b', hermesDir: '/h', cliVersion: '0.3.0' },
      releaseId: 'id-1',
      sourceMap: false,
    },
    {
      split: async (request) => {
        expect(request).toMatchObject({
          entry: '/app/src/main.tsx',
          cwd: '/app',
          captureMaps: false,
          appRoot: '/app',
          appEntry: 'src/main.tsx',
        })
        return { app: sampleAppCode(), fonts: [] }
      },
      compile: async (_nitro, code, options) => {
        expect(options).toEqual({ sourceMap: false })
        compiled = code
        return { bytecode: new Uint8Array([1]) }
      },
    },
  )
  expect(compiled.startsWith('globalThis.__torqUpdateId="id-1";\n')).toBe(true)
  expect(result.frameworkId).toBe(FRAMEWORK_ID)
})

test("buildCwd is the Xcode project's folder for iOS and the app root for Android", () => {
  const app = { name: 'A', entry: 'e', reactCompiler: true, iosProject: 'NitroUI Example.xcodeproj' }
  expect(buildCwd('/r', app, 'ios')).toBe('/r')
  expect(buildCwd('/r', { ...app, iosProject: 'ios/NitroUI.xcodeproj' }, 'ios')).toBe('/r/ios')
  expect(buildCwd('/r', app, 'android')).toBe('/r')
})

// A stand-in for NitroUI's bundler and for Rolldown: the split builds one chunk and wraps it as NitroUI does, and the
// fake `build` gives a map only when it is asked for one.
async function fakeBundler(base: string, staticFramework?: string): Promise<{ bundlerDir: string; root: string }> {
  const bundlerDir = join(base, 'bundler')
  await mkdir(join(bundlerDir, 'node_modules/rolldown'), { recursive: true })
  await Bun.write(
    join(bundlerDir, 'node_modules/rolldown/index.js'),
    `exports.build = async (options) => {
  const map = { version: 3, sources: ['../src/index.tsx'], names: [], mappings: 'AAAA' }
  return {
    output: [
      {
        type: 'chunk',
        fileName: 'app.js',
        code: 'console.log("hello")',
        map: options.output?.sourcemap ? { toString: () => JSON.stringify(map) } : null,
      },
    ],
  }
}
exports.version = 'fake'
`,
  )
  await Bun.write(join(bundlerDir, 'node_modules/rolldown/package.json'), '{"name":"rolldown","main":"index.js"}')
  await mkdir(join(bundlerDir, 'src'), { recursive: true })
  await Bun.write(
    join(bundlerDir, 'src/staticFramework.ts'),
    staticFramework ??
      `import { build } from 'rolldown'
export async function splitStaticFramework(entry: string, options: object) {
  const result = await build({ input: entry, output: { format: 'cjs' } })
  const chunks = result.output.map((c: any) => '"./' + c.fileName + '": function(require, module, exports) {\\n' + c.code + '\\n}')
  return { framework: '', app: '(function () {\\n  start({' + chunks.join(',\\n') + '})\\n})()\\n' }
}
`,
  )
  const root = join(base, 'app')
  await mkdir(root, { recursive: true })
  return { bundlerDir, root }
}

test('the split child with captureMaps writes the same app string as without it, and the chunk map', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-capture-')))
  const { bundlerDir, root } = await fakeBundler(base)
  const request = {
    bundlerDir,
    entry: join(root, 'src/index.tsx'),
    platform: 'android' as const,
    reactCompiler: false,
    cwd: root,
    appRoot: root,
    appEntry: 'src/index.tsx',
  }
  const plain = await splitInChild({ ...request, captureMaps: false })
  const captured = await splitInChild({ ...request, captureMaps: true })
  expect(plain.appMap).toBeUndefined()
  expect(plain.app).toContain('console.log("hello")')
  expect(captured.app).toBe(plain.app)
  expect(captured.mapError).toBeUndefined()
  // The chunk's code starts on the third line of the app string (index 2), and its source is app-relative.
  expect(captured.appMap).toEqual({
    version: 3,
    sections: [
      {
        offset: { line: 2, column: 0 },
        map: { version: 3, sources: ['src/index.tsx'], names: [], mappings: 'AAAA' },
      },
    ],
  })
})

test('a staticFramework.ts with two Rolldown imports gives a mapError and still an app string', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-capture-')))
  const changed = `import { build } from 'rolldown'
import { version } from 'rolldown'
export async function splitStaticFramework(entry: string, options: object) {
  await build({ input: entry })
  return { framework: '', app: 'app-string ' + version }
}
`
  const { bundlerDir, root } = await fakeBundler(base, changed)
  const result = await splitInChild({
    bundlerDir,
    entry: join(root, 'src/index.tsx'),
    platform: 'ios',
    reactCompiler: false,
    cwd: root,
    captureMaps: true,
    appRoot: root,
    appEntry: 'src/index.tsx',
  })
  expect(result.mapError).toBe("NitroUI's split changed")
  expect(result.appMap).toBeUndefined()
  // The split ran against the real Rolldown module, not the wrapper: `version` is the fake's own.
  expect(result.app).toBe('app-string fake')
})

test("buildBundle gives back the split's fonts", async () => {
  const app = { name: 'A', entry: 'src/index.tsx', reactCompiler: true, iosProject: 'ios/NitroUI.xcodeproj' }
  const nitro = { cliDir: '', bundlerDir: '/b', hermesDir: '/h', cliVersion: '0.3.0' }
  const fonts = [{ name: `nitro_font_${'a'.repeat(64)}`, format: 'otf', bytes: new Uint8Array([1, 2]) }]
  const built = await buildBundle(
    { root: '/app', app, platform: 'ios', nitro, releaseId: 'id-1', sourceMap: false },
    { split: async () => ({ app: sampleAppCode(), fonts }), compile: async () => ({ bytecode: new Uint8Array([1]) }) },
  )
  expect(built.fonts).toEqual(fonts)
})

test('buildBundle composes the map and asks hermesc for its own only when the split gave one', async () => {
  const appMap = (await Bun.file(join(import.meta.dir, 'fixtures/maps/app.map.json')).json()) as IndexMap
  const hermesMap = await Bun.file(join(import.meta.dir, 'fixtures/maps/main.hbc.map')).text()
  const app = { name: 'A', entry: 'src/index.tsx', reactCompiler: true, iosProject: 'ios/NitroUI.xcodeproj' }
  const nitro = { cliDir: '', bundlerDir: '/b', hermesDir: '/h', cliVersion: '0.3.0' }
  const asked: boolean[] = []
  const compile = async (_nitro: unknown, _code: string, options: { sourceMap: boolean }) => {
    asked.push(options.sourceMap)
    const bytecode = new Uint8Array([1, 2, 3])
    return options.sourceMap ? { bytecode, map: hermesMap } : { bytecode }
  }
  const input = { root: '/app', app, platform: 'android' as const, nitro, releaseId: 'id-1', sourceMap: true }

  const built = await buildBundle(input, { split: async () => ({ app: sampleAppCode(), fonts: [], appMap }), compile })
  expect(built.mapError).toBeUndefined()
  expect([built.sourceMap?.[0], built.sourceMap?.[1]]).toEqual([0x1f, 0x8b])

  const failed = await buildBundle(input, {
    split: async () => ({ app: sampleAppCode(), fonts: [], mapError: 'no map' }),
    compile,
  })
  expect(failed.sourceMap).toBeUndefined()
  expect(failed.mapError).toBe('no map')
  expect(failed.bytecode).toEqual(new Uint8Array([1, 2, 3]))

  const off = await buildBundle(
    { ...input, sourceMap: false },
    { split: async () => ({ app: sampleAppCode(), fonts: [] }), compile },
  )
  expect(off.sourceMap).toBeUndefined()
  expect(off.mapError).toBeUndefined()
  // Asked for a map, a failed split, and no map at all.
  expect(asked).toEqual([true, false, false])
})

test('the code hash ignores the release id and the prelude, and the map counts the prelude lines', async () => {
  const app = { name: 'A', entry: 'src/index.tsx', reactCompiler: true, iosProject: 'ios/NitroUI.xcodeproj' }
  const nitro = { cliDir: '', bundlerDir: '/b', hermesDir: '/h', cliVersion: '0.3.0' }
  const appMap: IndexMap = {
    version: 3,
    sections: [
      { offset: { line: 0, column: 0 }, map: { version: 3, sources: ['src/index.tsx'], names: [], mappings: 'AAAA' } },
    ],
  }
  let compiled = ''
  const build = async (extra: { releaseId?: string; prelude?: string; banner?: boolean; code?: string } = {}) => {
    const { code = sampleAppCode(), ...overrides } = extra
    return buildBundle(
      { root: '/app', app, platform: 'android', nitro, releaseId: 'id-1', sourceMap: true, ...overrides },
      {
        split: async () => ({ app: code, fonts: [], appMap }),
        compile: async (_nitro, text) => {
          compiled = text
          // Bytecode offset 0 comes from the fourth line of the compiled code.
          const map = { version: 3, sources: ['main.js'], names: [], mappings: 'AAGA' }
          return { bytecode: new Uint8Array([1]), map: JSON.stringify(map) }
        },
      },
    )
  }

  const plain = await build()
  expect(plain.codeSha256).toBe(await sha256Hex(sampleAppCode()))
  expect((await build({ releaseId: 'id-2' })).codeSha256).toBe(plain.codeSha256)
  expect((await build({ code: sampleAppCode('1') })).codeSha256).not.toBe(plain.codeSha256)

  // No newline at the end: one is added, so the app's code still starts its own line.
  const built = await build({ prelude: 'first();\nsecond();' })
  expect(built.codeSha256).toBe(plain.codeSha256)
  expect(compiled).toBe(`globalThis.__torqUpdateId="id-1";\nfirst();\nsecond();\n${sampleAppCode()}`)
  const map = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(built.sourceMap as Uint8Array<ArrayBuffer>)))
  expect(originalPositionFor(new TraceMap(map), { line: 1, column: 0 })).toMatchObject({
    source: 'src/index.tsx',
    line: 1,
  })

  await build({ prelude: 'first();\n', banner: false })
  expect(compiled).toBe(`first();\n${sampleAppCode()}`)
})
