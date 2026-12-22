import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { canonicalManifest, generateKeyPair, sha256Hex } from 'torq-protocol'
import { ENGINE } from 'torq-rn-fingerprint'
import { compileBytecode, findRnHermesc, hermescBytecodeVersion } from '../src/bundle/hermes'
import {
  bareEntry,
  buildRnBundle,
  realRnBuildDeps,
  RENDERS_PROVIDER,
  rnHermescFlags,
  rnPublishFlags,
} from '../src/bundle/rn/build'
import { assertNodeVersion, rnBundleCommand, runRnBundle } from '../src/bundle/rn/bundle'
import { realCliDeps, runCli } from '../src/cli'
import type { TorqConfig } from '../src/config'
import { releaseManifest } from '../src/commands/publish'
import { makeContext } from './helpers'
import {
  ADMIN_TOKEN,
  binaryRow,
  BUNDLE_WITH_CLIENT,
  fakeRnDeps,
  frameworkEntry,
  hermesBytes,
  installTorqPackage,
  makeRnApp,
  RN_ID,
  startFakeConsole,
  type FakeConsole,
} from './rn-helpers'

const temp: string[] = []
async function tmp(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'torq-rn-build-')))
  temp.push(dir)
  return dir
}
afterAll(async () => {
  for (const dir of temp) await rm(dir, { recursive: true, force: true })
})

const config = (extra: Partial<TorqConfig> = {}): TorqConfig => ({
  appId: 'rn-app',
  channel: 'production',
  server: null,
  workerName: 'torq',
  framework: 'react-native',
  ...extra,
})

let appRoot = ''
beforeAll(async () => {
  appRoot = await makeRnApp(null)
  temp.push(appRoot)
})

const build = (deps: ReturnType<typeof fakeRnDeps>['deps'], overrides: Record<string, unknown> = {}) =>
  buildRnBundle(
    {
      root: appRoot,
      config: config(),
      platform: 'ios',
      expo: false,
      releaseId: 'rel-1',
      sourceMap: true,
      ...overrides,
    },
    deps,
  )

describe('the source map', () => {
  test('the banner moves every map line down by one', async () => {
    const { deps, calls } = fakeRnDeps()
    const built = await build(deps)
    expect(calls.compile[0]?.code.startsWith('globalThis.__torqUpdateId="rel-1";\n')).toBe(true)
    const gz = built.sourceMap
    expect(gz).toBeDefined()
    const map = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(gz as Uint8Array<ArrayBuffer>))) as Record<
      string,
      unknown
    >
    expect(map.sourcesContent).toBeUndefined()
    expect(map.x_hermes_function_offsets).toEqual({ '0': [0] })
    expect(map.x_torq).toMatchObject({ v: 1, releaseId: 'rel-1', platform: 'ios' })
    // Bytecode (line 1) is `main.js` line 2: the banner is line 1. Metro's line 1 is that line, so the answer is
    // `App.js` line 1. Without the shift it would be line 2.
    const position = originalPositionFor(new TraceMap(map as never), { line: 1, column: 0 })
    expect({ source: position.source, line: position.line }).toEqual({ source: 'App.js', line: 1 })
  })

  test('Metro sources under the app root become app-relative', async () => {
    const { deps } = fakeRnDeps({
      bundle: async (command) => ({
        code: 'globalThis.__torqClient = {}',
        map: JSON.stringify({ version: 3, sources: [join(appRoot, 'src/App.js')], names: [], mappings: 'AAAA;AACA' }),
        assetsDir: join(command.tmp, 'assets'),
      }),
    })
    const built = await build(deps)
    const map = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(built.sourceMap as Uint8Array<ArrayBuffer>))) as {
      sources: string[]
    }
    expect(map.sources).toEqual(['src/App.js'])
  })

  test("Metro's index map, one section per module, is composed as it is", async () => {
    const section = (line: number, source: string) => ({
      offset: { line, column: 0 },
      map: { version: 3, sources: [source], names: [], mappings: 'AAAA', sourcesContent: ['x'] },
    })
    const { deps } = fakeRnDeps({
      bundle: async (command) => ({
        code: 'globalThis.__torqClient = {}',
        map: JSON.stringify({
          version: 3,
          sections: [section(0, join(appRoot, 'src/App.js')), section(1, '__prelude__')],
        }),
        assetsDir: join(command.tmp, 'assets'),
      }),
    })
    const built = await build(deps)
    expect(built.mapError).toBeUndefined()
    const map = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(built.sourceMap as Uint8Array<ArrayBuffer>))) as {
      sources: string[]
    }
    expect(map.sources).toContain('src/App.js')
  })

  test('no map is asked for, and none is made, without sourceMap', async () => {
    const { deps, calls } = fakeRnDeps()
    const built = await build(deps, { sourceMap: false })
    expect(built.sourceMap).toBeUndefined()
    expect(calls.compile[0]?.options.sourceMap).toBe(false)
  })
})

describe('the code hash and the prelude', () => {
  test('the hash ignores the release id and the prelude, and changes with the code', async () => {
    const hash = async (bundleCode?: string, overrides: Record<string, unknown> = {}) =>
      (await build(fakeRnDeps({ bundleCode }).deps, overrides)).codeSha256
    const plain = await hash()
    expect(plain).toBe(await sha256Hex(BUNDLE_WITH_CLIENT))
    expect(await hash(undefined, { releaseId: 'rel-2' })).toBe(plain)
    expect(await hash(undefined, { prelude: 'first();\n' })).toBe(plain)
    expect(await hash(undefined, { store: true })).toBe(plain)
    expect(await hash(`${BUNDLE_WITH_CLIENT}more()\n`)).not.toBe(plain)
  })

  test('the prelude is compiled after the banner, and the map counts its lines', async () => {
    let compiled = ''
    const { deps } = fakeRnDeps({
      compile: async (_hermesc, code) => {
        compiled = code
        // Bytecode offset 0 comes from the fourth line of the compiled code: Metro's line 1.
        const map = { version: 3, sources: ['main.js'], names: [], mappings: 'AAGA' }
        return { bytecode: hermesBytes(), map: JSON.stringify(map) }
      },
    })
    const built = await build(deps, { prelude: 'first();\nsecond();' })
    expect(compiled).toBe(`globalThis.__torqUpdateId="rel-1";\nfirst();\nsecond();\n${BUNDLE_WITH_CLIENT}`)
    const map = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(built.sourceMap as Uint8Array<ArrayBuffer>)))
    expect(originalPositionFor(new TraceMap(map), { line: 1, column: 0 })).toMatchObject({ source: 'App.js', line: 1 })
  })

  test('a store build ignores the prelude', async () => {
    const { deps, calls } = fakeRnDeps()
    await build(deps, { store: true, prelude: 'first();\n' })
    expect(calls.compile[0]?.code).toBe(BUNDLE_WITH_CLIENT)
  })
})

describe('TorqProvider in the bundle', () => {
  test("the app's <TorqProvider> matches, as Babel compiles it, minified or not", () => {
    for (const line of [
      // Liken's root layout (Expo 58, React Compiler), from `expo export:embed --minify false`.
      't1 = /*#__PURE__*/(0, _reactJsxRuntime.jsx)(_reactNativeTorq.TorqProvider, {',
      '(0,r.jsx)(n.TorqProvider,{children:(0,r.jsx)(a,{})})',
      // The React Native 0.89 template's index.js wrapped in it: Metro inlines the require in a Release bundle.
      'var App = () => /*#__PURE__*/(0, _jsxRuntime.jsx)(require(_dependencyMap[4]).TorqProvider, {',
      '(0, _jsxRuntime.jsx)(_$$_REQUIRE(_dependencyMap[4], "react-native-torq").TorqProvider, {',
      '(0, _jsxRuntime.jsxs)(_reactNativeTorq.TorqProvider, { children: [a, b] })',
      'React.createElement(_reactNativeTorq.TorqProvider, null, app)',
      'React.createElement(_reactNativeTorq.TorqProvider)',
      'jsxDEV(TorqProvider, { children: app }, void 0, false)',
    ])
      expect(RENDERS_PROVIDER.test(line)).toBe(true)
  })

  test("react-native-torq's own code does not match: it defines and exports the provider but renders none", () => {
    for (const line of [
      'Object.defineProperty(exports, "TorqProvider", {',
      'var TorqProvider = core.TorqProvider;',
      'TorqProvider: (0, _provider.createTorqProvider)(runtime, {',
      'TorqProvider: (0, require(_dependencyMap[4]).createTorqProvider)(runtime, {',
      'return function TorqProvider({',
      '/** `TorqProvider` installs this once capture is running in a Release build. */',
      ' * Builds the `<TorqProvider>` of one core.',
    ])
      expect(RENDERS_PROVIDER.test(line)).toBe(false)
  })

  test('the build reports it', async () => {
    expect((await build(fakeRnDeps().deps)).rendersProvider).toBe(true)
    expect((await build(fakeRnDeps({ bundleCode: 'globalThis.__torqClient = {}' }).deps)).rendersProvider).toBe(false)
  })
})

describe('refusals', () => {
  test('a bundle without __torqClient', async () => {
    const { deps } = fakeRnDeps({ bundleCode: 'console.log(1)' })
    await expect(build(deps)).rejects.toThrow(
      "The bundle has no __torqClient: import 'react-native-torq' in the app's entry file (torq doctor checks this).",
    )
  })

  test('hermesc writing another bytecode version than it says', async () => {
    const { deps } = fakeRnDeps({ produced: 99 })
    await expect(build(deps)).rejects.toThrow('hermesc wrote bytecode version 99, but /fake/hermesc -version says 96')
  })

  test('an engine mismatch', async () => {
    const root = await makeRnApp(null)
    await installTorqPackage(root, 'expo-fingerprint@0.21.0+torq0')
    const { deps } = fakeRnDeps()
    await expect(build(deps, { root })).rejects.toThrow(
      `ios: the installed react-native-torq names the fingerprint engine expo-fingerprint@0.21.0+torq0, and this CLI computes ${ENGINE}.`,
    )
  })

  test('Node 22.10', () => {
    expect(() => assertNodeVersion('v22.10.0\n')).toThrow(
      "Node 22.10.0 is too old to run React Native's bundle command. Torq needs Node 22.11.0 or later.",
    )
    expect(() => assertNodeVersion('v22.11.0\n')).not.toThrow()
    expect(() => assertNodeVersion('v26.0.0')).not.toThrow()
  })

  describe('and their exit code', () => {
    let console_: FakeConsole
    beforeAll(() => {
      console_ = startFakeConsole()
    })
    afterAll(() => console_.stop())
    afterEach(() => {
      console_.frameworks.length = 0
      console_.rows.length = 0
      console_.posted.length = 0
    })

    async function app(engine: string | null = ENGINE): Promise<string> {
      const root = await makeRnApp({ server: console_.url, console: console_.url })
      const keys = await generateKeyPair()
      await Bun.write(join(root, '.torq/private-key.pem'), keys.privatePem)
      await Bun.write(join(root, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
      if (engine !== null) await installTorqPackage(root, engine)
      return root
    }

    async function publish(
      root: string,
      deps: ReturnType<typeof fakeRnDeps>['deps'],
      argv = ['publish'],
    ): Promise<{ code: number; error: string }> {
      const { ctx } = makeContext(root, { TORQ_ADMIN_TOKEN: ADMIN_TOKEN })
      const errors = spyOn(console, 'error').mockImplementation(() => {})
      try {
        const code = await runCli(argv, ctx, { ...realCliDeps, rnBuild: deps })
        return { code, error: errors.mock.calls.flat().join('\n') }
      } finally {
        errors.mockRestore()
      }
    }

    test('no __torqClient: exit 1, nothing published', async () => {
      console_.frameworks.push(frameworkEntry(RN_ID))
      const { deps } = fakeRnDeps({ bundleCode: 'console.log(1)' })
      const { code, error } = await publish(await app(), deps)
      expect(code).toBe(1)
      expect(error).toContain("The bundle has no __torqClient: import 'react-native-torq' in the app's entry file")
      expect(console_.posted).toHaveLength(0)
    })

    test('an engine mismatch: exit 1, nothing published', async () => {
      console_.frameworks.push(frameworkEntry(RN_ID))
      const { deps, calls } = fakeRnDeps()
      const { code, error } = await publish(await app('expo-fingerprint@0.21.0+torq0'), deps)
      expect(code).toBe(1)
      expect(error).toContain(
        'the installed react-native-torq names the fingerprint engine expo-fingerprint@0.21.0+torq0',
      )
      expect(calls.bundle).toHaveLength(0)
      expect(console_.posted).toHaveLength(0)
    })

    test('a registered build with another bytecode version: exit 1 naming the build and both versions, before bundling', async () => {
      console_.frameworks.push(frameworkEntry(RN_ID, { versions: ['2.4.0/45'] }))
      console_.rows.push(binaryRow(RN_ID, { bytecodeVersion: 99, binaryVersion: '2.4.0/45' }))
      const { deps, calls } = fakeRnDeps({ bytecodeVersion: 96 })
      const { code, error } = await publish(await app(), deps, ['publish', '--platform', 'ios'])
      expect(code).toBe(1)
      expect(error).toContain(
        "ios: build 2.4.0/45 on this fingerprint was built with Hermes bytecode version 99, and this machine's hermesc writes version 96.",
      )
      expect(calls.bundle).toHaveLength(0)
      expect(console_.posted).toHaveLength(0)
    })

    test('Node 22.10: exit 1 naming the version', async () => {
      console_.frameworks.push(frameworkEntry(RN_ID))
      const dir = await tmp()
      const old = join(dir, 'node')
      await writeFile(old, '#!/bin/sh\necho v22.10.0\n')
      await chmod(old, 0o755)
      const before = process.env.NODE_BINARY
      process.env.NODE_BINARY = old
      try {
        const { deps } = fakeRnDeps({ bundle: runRnBundle })
        const { code, error } = await publish(await app(), deps)
        expect(code).toBe(1)
        expect(error).toContain('Node 22.10.0 is too old')
      } finally {
        if (before === undefined) delete process.env.NODE_BINARY
        else process.env.NODE_BINARY = before
      }
      expect(console_.posted).toHaveLength(0)
    })
  })
})

describe('findRnHermesc', () => {
  const host = (platform: string, arch: string) => {
    const was = { platform: process.platform, arch: process.arch }
    Object.defineProperty(process, 'platform', { value: platform })
    Object.defineProperty(process, 'arch', { value: arch })
    return () => {
      Object.defineProperty(process, 'platform', { value: was.platform })
      Object.defineProperty(process, 'arch', { value: was.arch })
    }
  }

  async function tree(files: string[]): Promise<string> {
    const root = await tmp()
    await mkdir(join(root, 'node_modules/react-native'), { recursive: true })
    await writeFile(join(root, 'node_modules/react-native/package.json'), '{"name":"react-native"}')
    await mkdir(join(root, 'node_modules/hermes-compiler'), { recursive: true })
    await writeFile(join(root, 'node_modules/hermes-compiler/package.json'), '{"name":"hermes-compiler"}')
    for (const file of files) {
      await mkdir(join(root, file, '..'), { recursive: true })
      await writeFile(join(root, file), '')
    }
    return root
  }

  const POD = 'ios/Pods/hermes-engine/destroot/bin/hermesc'
  const OSX = 'node_modules/hermes-compiler/hermesc/osx-bin/hermesc'
  const LINUX = 'node_modules/hermes-compiler/hermesc/linux64-bin/hermesc'

  test('the Pods path wins on iOS, and only there', async () => {
    const restore = host('darwin', 'arm64')
    try {
      const root = await tree([POD, OSX])
      expect(findRnHermesc(root, 'ios')).toBe(join(root, POD))
      expect(findRnHermesc(root, 'android')).toBe(join(root, OSX))
    } finally {
      restore()
    }
  })

  test('hermesc/osx-bin/hermesc on macOS', async () => {
    const restore = host('darwin', 'arm64')
    try {
      const root = await tree([OSX])
      expect(findRnHermesc(root, 'ios')).toBe(join(root, OSX))
    } finally {
      restore()
    }
  })

  test('hermesc/linux64-bin/hermesc on Linux x64', async () => {
    const restore = host('linux', 'x64')
    try {
      const root = await tree([LINUX, OSX])
      expect(findRnHermesc(root, 'android')).toBe(join(root, LINUX))
    } finally {
      restore()
    }
  })

  test('a tree without the file, and another host, give the refusal', async () => {
    let restore = host('darwin', 'arm64')
    try {
      expect(() => findRnHermesc(join(tmpdir(), 'torq-no-such-app'), 'ios')).toThrow(
        'hermes-compiler has no hermesc for darwin-arm64. Torq publishes React Native apps from macOS or Linux x64.',
      )
      const root = await tree([LINUX])
      expect(() => findRnHermesc(root, 'ios')).toThrow('hermes-compiler has no hermesc for darwin-arm64.')
    } finally {
      restore()
    }
    restore = host('win32', 'x64')
    try {
      const root = await tree([OSX, LINUX])
      expect(() => findRnHermesc(root, 'android')).toThrow(
        'hermes-compiler has no hermesc for win32-x64. Torq publishes React Native apps from macOS or Linux x64.',
      )
    } finally {
      restore()
    }
  })
})

describe('the bundle command', () => {
  /** A folder where `react-native` and, for Expo, `expo` and `@expo/cli` are installed. */
  async function app(expo: boolean): Promise<string> {
    const root = await tmp()
    const packages: [string, object][] = [['react-native', {}]]
    // As @expo/cli 58 and 59 have it: no `main`, and `exports` naming `build/src/index.js`.
    if (expo) {
      packages.push(
        ['expo', {}],
        ['expo/node_modules/@expo/cli', { exports: { '.': { default: './build/src/index.js' } } }],
      )
    }
    for (const [name, extra] of packages) {
      await mkdir(join(root, 'node_modules', name, 'build/src'), { recursive: true })
      await writeFile(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, ...extra }))
    }
    if (expo) await writeFile(join(root, 'node_modules/expo/node_modules/@expo/cli/build/src/index.js'), '')
    return root
  }

  const command = (root: string, extra: Record<string, unknown> = {}) =>
    rnBundleCommand({
      root,
      platform: 'ios',
      expo: false,
      tmp: '/t',
      entry: `${root}/index.js`,
      env: { PATH: '/bin' },
      ...extra,
    })

  test("the store build's command writes no map on iOS, so Metro adds no sourceMappingURL line", async () => {
    const root = await app(false)
    const found = command(root, { store: true })
    expect(found.args).not.toContain('--sourcemap-output')
    expect(found.args).not.toContain('--sourcemap-sources-root')
    expect(found.map).toBeNull()
    expect(command(root).map).toBe('main.js.map')
  })

  test("the store build's command names Gradle's packager map on Android", async () => {
    const root = await app(false)
    const found = command(root, { store: true, platform: 'android' })
    expect(found.args).toContain('/t/index.android.bundle.packager.map')
    expect(found.map).toBe('index.android.bundle.packager.map')
  })

  test('bare apps run react-native/scripts/bundle.js with the template defaults', async () => {
    const root = await app(false)
    const found = command(root)
    expect(found.node).toBe('node')
    expect(found.args).toEqual([
      join(root, 'node_modules/react-native/scripts/bundle.js'),
      '--platform',
      'ios',
      '--dev',
      'false',
      '--minify',
      'false',
      '--entry-file',
      `${root}/index.js`,
      '--reset-cache',
      '--bundle-output',
      '/t/main.js',
      '--sourcemap-output',
      '/t/main.js.map',
      '--sourcemap-sources-root',
      root,
      '--assets-dest',
      '/t/assets',
    ])
  })

  test('Expo apps run @expo/cli export:embed', async () => {
    const root = await app(true)
    const found = command(root, { expo: true, platform: 'android' })
    expect(found.args.slice(0, 3)).toEqual([
      join(root, 'node_modules/expo/node_modules/@expo/cli/build/src/index.js'),
      'export:embed',
      '--platform',
    ])
    expect(found.args[3]).toBe('android')
  })

  test('torq.json bundle settings override each default', async () => {
    const root = await app(false)
    const found = command(root, {
      entry: `${root}/src/main.js`,
      settings: { config: 'metro.release.config.js', extraArgs: ['--max-workers', '2'] },
      env: { PATH: '/bin', NODE_BINARY: '/opt/node/bin/node' },
    })
    expect(found.node).toBe('/opt/node/bin/node')
    const at = (flag: string) => found.args[found.args.indexOf(flag) + 1]
    expect(at('--entry-file')).toBe(`${root}/src/main.js`)
    expect(at('--config')).toBe(join(root, 'metro.release.config.js'))
    // The extra arguments come after `--config` and before `--reset-cache`.
    const order = ['--config', '--max-workers', '--reset-cache'].map((flag) => found.args.indexOf(flag))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(order.every((i) => i > 0)).toBe(true)
    expect(at('--max-workers')).toBe('2')
  })

  test('the entry and hermesFlags settings reach the build', async () => {
    const { deps, calls } = fakeRnDeps({
      entry: async ({ settings }) => join(appRoot, settings?.entryFile ?? 'index.js'),
    })
    await build(deps, {
      platform: 'android',
      config: config({ bundle: { android: { entryFile: 'src/main.js', hermesFlags: ['-O0'] } } }),
    })
    expect(calls.bundle[0]?.args).toContain(join(appRoot, 'src/main.js'))
    expect(calls.compile[0]?.options.flags).toEqual(['-w', '-emit-binary', '-max-diagnostic-width=80', '-O0', '-g0'])
  })

  test('the child gets NODE_ENV=production', async () => {
    const root = await app(false)
    expect(command(root, { env: { PATH: '/bin', NODE_ENV: 'development' } }).env).toMatchObject({
      NODE_ENV: 'production',
      PATH: '/bin',
    })
    // A real run: the child prints what it sees.
    const dir = await tmp()
    const script = join(dir, 'print-env.js')
    await writeFile(
      script,
      "require('fs').writeFileSync(process.argv[process.argv.indexOf('--bundle-output') + 1], process.env.NODE_ENV);\n" +
        "require('fs').writeFileSync(process.argv[process.argv.indexOf('--sourcemap-output') + 1], '{}')\n",
    )
    const result = await runRnBundle({
      node: process.env.NODE_BINARY || 'node',
      args: [script, '--bundle-output', join(dir, 'main.js'), '--sourcemap-output', join(dir, 'main.js.map')],
      env: { ...process.env, NODE_ENV: 'production' },
      cwd: dir,
      tmp: dir,
    })
    expect(result.code).toBe('production')
    expect(result.assetsDir).toBe(join(dir, 'assets'))
  })
})

describe('hermesc flags', () => {
  test("React Native's own flags per platform", () => {
    expect(rnHermescFlags('ios')).toEqual(['-emit-binary', '-max-diagnostic-width=80', '-O'])
    expect(rnHermescFlags('android')).toEqual([
      '-w',
      '-emit-binary',
      '-max-diagnostic-width=80',
      '-O',
      '-output-source-map',
    ])
    expect(rnPublishFlags('ios')).toEqual(['-emit-binary', '-max-diagnostic-width=80', '-O', '-g0'])
  })

  /** A hermesc that records its arguments and writes a file for each output. */
  async function fakeHermesc(): Promise<{ path: string; args: () => Promise<string[]> }> {
    const dir = await tmp()
    const path = join(dir, 'hermesc')
    await writeFile(
      path,
      `#!/bin/sh
if [ "$1" = "-version" ]; then echo "Hermes JavaScript compiler"; echo "  HBC bytecode version: 96"; exit 0; fi
printf '%s\\n' "$@" > "${dir}/args.txt"
printf 'bytes' > main.hbc
printf '{"version":3,"sources":[],"mappings":""}' > main.hbc.map
`,
    )
    await chmod(path, 0o755)
    return { path, args: async () => (await readFile(join(dir, 'args.txt'), 'utf8')).trim().split('\n') }
  }

  test('-output-source-map is passed once, whichever flags set it', async () => {
    const { path, args } = await fakeHermesc()
    for (const platform of ['ios', 'android'] as const) {
      await compileBytecode(path, 'x', { sourceMap: true, flags: rnPublishFlags(platform) })
      expect((await args()).filter((flag) => flag === '-output-source-map')).toHaveLength(1)
    }
    // Without a map, iOS passes none; Android's default flags carry it, and nothing reads the file.
    await compileBytecode(path, 'x', { sourceMap: false, flags: rnPublishFlags('ios') })
    expect(await args()).not.toContain('-output-source-map')
  })

  test("compileBytecode keeps NitroUI's flags when none are given", async () => {
    const { path, args } = await fakeHermesc()
    await compileBytecode(path, 'x', { sourceMap: true })
    expect(await args()).toEqual([
      '-O',
      '-g0',
      '-Xes6-block-scoping',
      '-Xasync-generators',
      '-emit-binary',
      '-output-source-map',
      '-out',
      'main.hbc',
      'main.js',
    ])
  })

  test('the bytecode version is read from hermesc -version', async () => {
    const { path } = await fakeHermesc()
    expect(await hermescBytecodeVersion(path)).toBe(96)
    await expect(hermescBytecodeVersion('/no/such/hermesc')).rejects.toThrow()
  })
})

describe('the manifest', () => {
  test('its bytes equal a checked-in file', async () => {
    const manifest = await releaseManifest(
      {
        releaseId: '019350aa-0000-7000-8000-000000000001',
        platform: 'ios',
        frameworkId: RN_ID,
        framework: 'react-native',
        bytecode: new Uint8Array([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, 1, 2, 3]),
        requires: { classes: [], images: [], fonts: [], reportsFrames: true, hasAssetsMarker: false },
      },
      {
        keyId: '0a1b2c3d',
        appId: 'rn-app',
        channel: 'production',
        createdAt: '2026-12-12T10:00:00.000Z',
        message: 'Fix the cart',
      },
    )
    const text = canonicalManifest(manifest)
    expect(text).toBe((await Bun.file(join(import.meta.dir, 'fixtures/rn/manifest.txt')).text()).trimEnd())
    expect(JSON.parse(text)).toMatchObject({
      framework: 'react-native',
      requires: { classes: [], images: [], fonts: [] },
    })
  })
})

describe('a bare app entry file', () => {
  test('is the per-platform file React Native picks, else index.js', async () => {
    const root = await tmp()
    await writeFile(join(root, 'index.js'), 'x')
    expect(await bareEntry(root, 'ios')).toBe(join(root, 'index.js'))
    expect(await bareEntry(root, 'android')).toBe(join(root, 'index.js'))
    await writeFile(join(root, 'index.android.js'), 'x')
    expect(await bareEntry(root, 'android')).toBe(join(root, 'index.android.js'))
    expect(await bareEntry(root, 'ios')).toBe(join(root, 'index.js'))
    await writeFile(join(root, 'index.ios.js'), 'x')
    expect(await bareEntry(root, 'ios')).toBe(join(root, 'index.ios.js'))
  })

  test('skips an empty index.ios.js (the Xcode script tests -s) but not an empty index.android.js', async () => {
    const root = await tmp()
    await writeFile(join(root, 'index.ios.js'), '')
    await writeFile(join(root, 'index.android.js'), '')
    expect(await bareEntry(root, 'ios')).toBe(join(root, 'index.js'))
    expect(await bareEntry(root, 'android')).toBe(join(root, 'index.android.js'))
  })

  test('a torq.json entryFile still wins, and the real deps use the same choice', async () => {
    const root = await tmp()
    await writeFile(join(root, 'index.android.js'), 'x')
    expect(await realRnBuildDeps.entry({ root, platform: 'android', expo: false })).toBe(join(root, 'index.android.js'))
    expect(
      await realRnBuildDeps.entry({ root, platform: 'android', expo: false, settings: { entryFile: 'src/main.js' } }),
    ).toBe(join(root, 'src/main.js'))
  })
})
