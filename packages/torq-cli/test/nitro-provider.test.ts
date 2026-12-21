// NitroUI's first release with `OTABundleProvider` (P4 in notifications-plan.md). Nothing here installs NitroUI: the
// bundlers are small fixtures that have the shape of NitroUI 0.7.0's and of 0.3.0's.
import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseCommand } from '../src/args'
import { buildBundle, type BuildDeps } from '../src/bundle/build'
import { indexMapFromSplit } from '../src/bundle/maps'
import {
  appBundlerOptions,
  nitroEnvFile,
  nitroOtaWarning,
  parseBundlerPlugins,
  requireNoNitroOtaBuild,
  resolveEnvFile,
} from '../src/bundle/nitro-config'
import { hasProviderBundler, isSupportedNitroUIVersion, resolveNitroUI } from '../src/bundle/resolve'
import { splitInChild, type SplitRequest } from '../src/bundle/split'
import { publishOptions, runPublish } from '../src/commands/publish'
import { readAppJson } from '../src/config'
import { generateKeyPair } from 'torq-protocol'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'

const legacy = { cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }
const provider = { ...legacy, cliVersion: '0.7.0' }
const app = { name: 'A', entry: 'src/index.tsx', reactCompiler: true, iosProject: 'ios/NitroUI.xcodeproj' }

describe('the supported range', () => {
  test('0.3.x and 0.7.x are supported, and nothing between or after', () => {
    for (const v of ['0.3.0', '0.3.9', '0.7.0', '0.7.4']) expect(isSupportedNitroUIVersion(v)).toBe(true)
    for (const v of [
      '0.2.1',
      '0.3.0-beta.1',
      '0.4.0',
      '0.5.0',
      '0.6.0',
      '0.6.1',
      '0.7.0-beta.1',
      '0.8.0',
      '1.0.0',
      '',
      'x',
    ])
      expect(isSupportedNitroUIVersion(v)).toBe(false)
  })

  test('only the release with the provider has the new bundler', () => {
    expect(hasProviderBundler('0.7.0')).toBe(true)
    expect(hasProviderBundler('0.7.9')).toBe(true)
    expect(hasProviderBundler('0.8.0')).toBe(false)
    expect(hasProviderBundler('0.3.5')).toBe(false)
    expect(hasProviderBundler('unchecked')).toBe(false)
  })

  async function installed(version: string): Promise<string> {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-resolve-')))
    for (const name of ['nitro-ui-cli', 'nitro-ui-bundler', 'nitro-hermes']) {
      await mkdir(join(base, 'node_modules', name), { recursive: true })
      await Bun.write(join(base, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
    }
    return base
  }

  test('the refusal names both ranges', async () => {
    await expect(resolveNitroUI(await installed('0.6.1'))).rejects.toThrow(
      'Torq needs >=0.3.0 <0.4.0 or >=0.7.0 <0.8.0',
    )
  })

  test('0.4 to 0.6 are told to upgrade to 0.7.x or stay on 0.3.x with nitro-ui-torq 0.6.x', async () => {
    for (const v of ['0.4.0', '0.5.0', '0.6.1']) {
      const error = await resolveNitroUI(await installed(v)).catch((e: Error) => e)
      expect(String(error)).toContain(`nitro-ui-cli ${v} is not supported`)
      expect(String(error)).toContain('Upgrade NitroUI to 0.7.x and use nitro-ui-torq 0.7.0 or later')
      expect(String(error)).toContain('stay on NitroUI 0.3.x with nitro-ui-torq 0.6.x')
    }
  })

  test('0.8 and later are told to use 0.7.x', async () => {
    const error = await resolveNitroUI(await installed('0.8.0')).catch((e: Error) => e)
    expect(String(error)).toContain('nitro-ui-cli 0.8.0 is not supported')
    expect(String(error)).toContain('has not been checked against this NitroUI release')
    expect(String(error)).toContain('Use NitroUI 0.7.x with nitro-ui-torq 0.7.0 or later')
  })
})

describe('what the app config gives', () => {
  test('bundler plugins are names or [name, options] pairs', () => {
    expect(parseBundlerPlugins(undefined)).toEqual([])
    expect(parseBundlerPlugins(['a', ['b', { x: 1 }]])).toEqual(['a', ['b', { x: 1 }]])
    for (const bad of ['a', [1], [['a']], [['a', 1, 2]], [''], {}]) {
      expect(() => parseBundlerPlugins(bad)).toThrow('app.json: bundler.plugins must be')
    }
  })

  describe('the env file, as NitroUI reads it', () => {
    const prepared = async (files: Record<string, string>) => {
      const root = await makeApp({ name: 'A' })
      for (const [name, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, name)), { recursive: true })
        await writeFile(join(root, name), text)
      }
      return root
    }
    const xcconfig = (value: string) => `NITRO_PROJECT_ROOT = /x\nNITRO_ENV_FILE = ${value}\nA = 1\n`
    const packages = (envFile: string | null) => JSON.stringify({ projectRoot: '/x', envFile })

    test('NITRO_ENV_FILE is made absolute from the app root, and empty means nothing was selected', () => {
      expect(nitroEnvFile('/app', 'ios', {})).toBeUndefined()
      expect(nitroEnvFile('/app', 'ios', { NITRO_ENV_FILE: '' })).toBeUndefined()
      expect(nitroEnvFile('/app', 'ios', { NITRO_ENV_FILE: '.env.staging' })).toBe('/app/.env.staging')
      expect(nitroEnvFile('/app', 'android', { NITRO_ENV_FILE: '/x/.env.staging' })).toBe('/x/.env.staging')
    })

    test('iOS reads the xcconfig that prepare wrote, undoing its // escape; empty means the .env files', async () => {
      const root = await prepared({ '.nitro/NitroUI.xcconfig': xcconfig('/Users/a/env/.env.staging') })
      expect(nitroEnvFile(root, 'ios', {})).toBe('/Users/a/env/.env.staging')
      const escaped = await prepared({ '.nitro/NitroUI.xcconfig': xcconfig('/a/$()/b/.env') })
      expect(nitroEnvFile(escaped, 'ios', {})).toBe('/a//b/.env')
      const none = await prepared({ '.nitro/NitroUI.xcconfig': xcconfig('') })
      expect(nitroEnvFile(none, 'ios', {})).toBeUndefined()
    })

    test('Android reads envFile from packages.json, where null means the .env files', async () => {
      const root = await prepared({ '.nitro/android/packages.json': packages('/Users/a/.env.staging') })
      expect(nitroEnvFile(root, 'android', {})).toBe('/Users/a/.env.staging')
      const none = await prepared({ '.nitro/android/packages.json': packages(null) })
      expect(nitroEnvFile(none, 'android', {})).toBeUndefined()
    })

    test('each platform reads its own record, and an unprepared or unreadable one gives nothing', async () => {
      const root = await prepared({
        '.nitro/NitroUI.xcconfig': xcconfig('/ios/.env'),
        '.nitro/android/packages.json': packages('/android/.env'),
      })
      expect(nitroEnvFile(root, 'ios', {})).toBe('/ios/.env')
      expect(nitroEnvFile(root, 'android', {})).toBe('/android/.env')
      expect(nitroEnvFile(await prepared({}), 'ios', {})).toBeUndefined()
      expect(nitroEnvFile(await prepared({ '.nitro/android/packages.json': '{' }), 'android', {})).toBeUndefined()
    })

    test('NITRO_ENV_FILE wins over the record, with a warning when they differ', async () => {
      const root = await prepared({ '.nitro/android/packages.json': packages('/prepared/.env') })
      const same = resolveEnvFile(root, 'android', { NITRO_ENV_FILE: '/prepared/.env' })
      expect(same).toEqual({ file: '/prepared/.env', warning: null })
      const other = resolveEnvFile(root, 'android', { NITRO_ENV_FILE: '/other/.env' })
      expect(other.file).toBe('/other/.env')
      expect(other.warning).toContain('/prepared/.env')
      expect(resolveEnvFile(root, 'android', {})).toEqual({ file: '/prepared/.env', warning: null })
      expect(resolveEnvFile(root, 'android', { NITRO_ENV_FILE: '' }).file).toBe('/prepared/.env')
    })
  })

  test('readAppJson reads ota.enabled and the bundler plugins as written', async () => {
    const plain = await makeApp({ name: 'A' })
    expect(await readAppJson(plain)).toMatchObject({ otaEnabled: false, bundlerPlugins: undefined })
    const set = await makeApp({ name: 'A', ota: { enabled: true }, bundler: { plugins: ['p', ['q', 1]] } })
    expect(await readAppJson(set)).toMatchObject({ otaEnabled: true, bundlerPlugins: ['p', ['q', 1]] })
    const off = await makeApp({ name: 'A', ota: { enabled: 'yes' } })
    expect((await readAppJson(off)).otaEnabled).toBe(false)
  })
})

describe('the options the split gets', () => {
  test('a release with the provider gets the app plugins and the env file; 0.3.x gets neither', () => {
    const withPlugins = { ...app, bundlerPlugins: ['p'] }
    expect(appBundlerOptions({ root: '/app', app: withPlugins, nitro: provider, envFile: '/app/.env.x' })).toEqual({
      appPlugins: { root: '/app', entries: ['p'] },
      envFile: '/app/.env.x',
    })
    // No plugins still passes the root, as NitroUI's CLI does.
    expect(appBundlerOptions({ root: '/app', app, nitro: provider })).toEqual({
      appPlugins: { root: '/app', entries: [] },
    })
    expect(appBundlerOptions({ root: '/app', app: withPlugins, nitro: legacy, envFile: '/app/.env.x' })).toEqual({})
  })

  test('buildBundle hands them to the split, and a bad plugin list stops the build', async () => {
    const requests: SplitRequest[] = []
    const deps: Pick<BuildDeps, 'split' | 'compile'> = {
      split: async (request) => {
        requests.push(request)
        return { app: sampleAppCode(), fonts: [] }
      },
      compile: async () => ({ bytecode: new Uint8Array([1]) }),
    }
    const input = {
      root: '/app',
      platform: 'ios' as const,
      releaseId: 'id-1',
      sourceMap: false,
      envFile: '/app/.env.x',
    }
    await buildBundle({ ...input, app: { ...app, bundlerPlugins: [['p', { a: 1 }]] }, nitro: provider }, deps)
    expect(requests[0]).toMatchObject({
      appPlugins: { root: '/app', entries: [['p', { a: 1 }]] },
      envFile: '/app/.env.x',
    })
    await buildBundle({ ...input, app: { ...app, bundlerPlugins: ['p'] }, nitro: legacy }, deps)
    expect(requests[1]?.appPlugins).toBeUndefined()
    expect(requests[1]?.envFile).toBeUndefined()
    await expect(
      buildBundle({ ...input, app: { ...app, bundlerPlugins: 'p' }, nitro: provider }, deps),
    ).rejects.toThrow('bundler.plugins')
    // 0.3.x ignores the key, so Torq does too.
    await buildBundle({ ...input, app: { ...app, bundlerPlugins: 'p' }, nitro: legacy }, deps)
    expect(requests).toHaveLength(2 + 1)
  })
})

describe('ota.enabled', () => {
  const otaApp = { ...app, otaEnabled: true }

  test('is refused on a release that reads it, and ignored on 0.3.x', () => {
    expect(() => requireNoNitroOtaBuild(otaApp, provider)).toThrow('ota.enabled')
    expect(() => requireNoNitroOtaBuild(otaApp, provider)).toThrow(/full-surface framework/)
    expect(() => requireNoNitroOtaBuild(otaApp, legacy)).not.toThrow()
    expect(() => requireNoNitroOtaBuild(app, provider)).not.toThrow()
  })

  test('buildBundle refuses before it splits', async () => {
    let split = 0
    await expect(
      buildBundle(
        { root: '/app', app: otaApp, platform: 'ios', nitro: provider, releaseId: 'id-1', sourceMap: false },
        {
          split: async () => {
            split += 1
            return { app: sampleAppCode(), fonts: [] }
          },
          compile: async () => ({ bytecode: new Uint8Array([1]) }),
        },
      ),
    ).rejects.toThrow('ota.enabled')
    expect(split).toBe(0)
  })

  describe('through the commands', () => {
    const buildDeps: BuildDeps = {
      resolve: async () => provider,
      split: async () => ({ app: sampleAppCode(), fonts: [] }),
      compile: async () => ({ bytecode: new Uint8Array([1]) }),
    }

    async function world(appJson: object): Promise<{ root: string; env: Record<string, string> }> {
      const root = await makeApp(appJson)
      await Bun.write(
        join(root, 'torq.json'),
        JSON.stringify({ appId: 'a', channel: 'production', server: 'http://127.0.0.1:9', workerName: 'torq' }),
      )
      const key = await generateKeyPair()
      return { root, env: { TORQ_TOKEN: 'secret', TORQ_PRIVATE_KEY: key.privatePem } }
    }

    for (const command of [['doctor'], ['publish'], ['publish', '--check']]) {
      test(`torq ${command.join(' ')} says so`, async () => {
        const { root, env } = await world({ name: 'A', ota: { enabled: true } })
        const errors: string[] = []
        const made = makeContext(root, env)
        const ctx = { ...made.ctx, err: (line: string) => errors.push(line) }
        const run = runPublish(ctx, publishOptions(parseCommand([...command, '--platform', 'ios']) as never), buildDeps)
        if (command.includes('--check')) {
          expect(await run).toBe(1)
          expect(errors.join('\n')).toContain('ota.enabled')
        } else {
          await expect(run).rejects.toThrow('ota.enabled')
        }
      })
    }

    test('an app with it off builds as before', async () => {
      const { root, env } = await world({ name: 'A', ota: { enabled: false } })
      await Bun.write(
        join(root, 'torq.json'),
        JSON.stringify({ appId: 'a', channel: 'production', server: null, workerName: 'torq' }),
      )
      const { ctx, lines } = makeContext(root, env)
      await runPublish(ctx, publishOptions(parseCommand(['doctor', '--platform', 'ios']) as never), buildDeps)
      expect(lines.join('\n')).toContain(`framework id: ${FRAMEWORK_ID}`)
    })
  })
})

describe('nitro-ota', () => {
  test('doctor warns when the app depends on it, in any dependency list', async () => {
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const root = await makeApp({ name: 'A' })
      await Bun.write(join(root, 'package.json'), JSON.stringify({ [field]: { 'nitro-ota': '^0.1.0' } }))
      expect(nitroOtaWarning(root)).toContain('depends on nitro-ota')
      expect(nitroOtaWarning(root)).toContain("replaces Torq's")
    }
    const without = await makeApp({ name: 'A' })
    await Bun.write(join(without, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui-core': '0.7.0' } }))
    expect(nitroOtaWarning(without)).toBeNull()
  })

  test('torq doctor prints the warning and still exits 0', async () => {
    const root = await makeApp({ name: 'A' })
    await Bun.write(join(root, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ota': '^0.1.0' } }))
    await Bun.write(
      join(root, 'torq.json'),
      JSON.stringify({ appId: 'a', channel: 'production', server: null, workerName: 'torq' }),
    )
    const { ctx, lines } = makeContext(root)
    await runPublish(ctx, publishOptions(parseCommand(['doctor', '--platform', 'ios']) as never), {
      resolve: async () => provider,
      split: async () => ({ app: sampleAppCode(), fonts: [] }),
      compile: async () => ({ bytecode: new Uint8Array([1]) }),
    })
    expect(lines.filter((l) => l.startsWith('warning: this app depends on nitro-ota'))).toHaveLength(1)
    expect(lines.join('\n')).toContain(`framework id: ${FRAMEWORK_ID}`)
  })
})

// A stand-in for NitroUI 0.7.0's split: `splitStaticFramework(entry, options, sourceMaps, fullSurface)` returns the maps of the
// app's chunks and the line each starts on. It writes what it was called with into the app string.
async function fakeProviderBundler(base: string): Promise<{ bundlerDir: string; root: string }> {
  const bundlerDir = join(base, 'bundler')
  await mkdir(join(bundlerDir, 'node_modules/rolldown'), { recursive: true })
  await writeFile(
    join(bundlerDir, 'node_modules/rolldown/index.js'),
    `exports.build = async () => { throw new Error('the capture wrapper must not be used') }`,
  )
  await writeFile(join(bundlerDir, 'node_modules/rolldown/package.json'), '{"name":"rolldown","main":"index.js"}')
  await mkdir(join(bundlerDir, 'src'), { recursive: true })
  await writeFile(
    join(bundlerDir, 'src/staticFramework.ts'),
    `import { build } from 'rolldown'
void build
export async function splitStaticFramework(entry: string, options: object, sourceMaps = false, fullSurface = false) {
  const map = { version: 3, sources: ['../src/index.tsx'], names: [], mappings: 'AAAA' }
  const seen = JSON.stringify({ options, sourceMaps, fullSurface, argumentCount: arguments.length })
  return {
    appMaps: sourceMaps ? [{ line: 2, map }] : [],
    framework: '',
    frameworkId: '',
    frameworkSpecifiers: [],
    app: '(function () {\\n  start({"./app.js": function(require, module, exports) {\\nseen(' + seen + ')\\n}})\\n})()\\n',
  }
}
`,
  )
  const root = join(base, 'app')
  await mkdir(root, { recursive: true })
  return { bundlerDir, root }
}

describe('the split child on a release with the five-argument split', () => {
  const request = (bundlerDir: string, root: string, more: Partial<SplitRequest> = {}): SplitRequest => ({
    bundlerDir,
    entry: join(root, 'src/index.tsx'),
    platform: 'android',
    reactCompiler: true,
    cwd: root,
    captureMaps: false,
    appRoot: root,
    appEntry: 'src/index.tsx',
    ...more,
  })
  const called = (code: string): { options: Record<string, unknown>; sourceMaps: boolean; fullSurface: boolean } =>
    JSON.parse(/seen\((.*)\)/.exec(code)?.[1] as string) as never

  test('passes the plugins and the env file, and keeps the full surface off', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-next-')))
    const { bundlerDir, root } = await fakeProviderBundler(base)
    const appPlugins = { root, entries: ['p', ['q', { a: 1 }]] as (string | [string, unknown])[] }
    const result = await splitInChild(request(bundlerDir, root, { appPlugins, envFile: join(root, '.env.x') }))
    const seen = called(result.app)
    expect(seen).toMatchObject({ sourceMaps: false, fullSurface: false })
    expect(seen.options).toMatchObject({
      mode: 'production',
      platform: 'android',
      reactCompiler: true,
      appPlugins,
      envFile: join(root, '.env.x'),
    })
    expect(result.appMap).toBeUndefined()
  })

  test('without them the options carry neither key', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-next-')))
    const { bundlerDir, root } = await fakeProviderBundler(base)
    const { options } = called((await splitInChild(request(bundlerDir, root))).app)
    expect('appPlugins' in options).toBe(false)
    expect('envFile' in options).toBe(false)
  })

  test("with captureMaps the split's own maps become the index map, and Rolldown is not wrapped", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-next-')))
    const { bundlerDir, root } = await fakeProviderBundler(base)
    const result = await splitInChild(request(bundlerDir, root, { captureMaps: true }))
    expect(called(result.app).sourceMaps).toBe(true)
    expect(result.mapError).toBeUndefined()
    expect(result.appMap).toEqual({
      version: 3,
      sections: [
        {
          offset: { line: 2, column: 0 },
          map: { version: 3, sources: ['src/index.tsx'], names: [], mappings: 'AAAA' },
        },
      ],
    })
  })

  test('a split that gives no chunk map, or none with the entry, is a mapError', async () => {
    const layout = { buildCwd: '/app', appRoot: '/app', appEntry: 'src/index.tsx' }
    expect(() => indexMapFromSplit([], layout)).toThrow('the split gave no app chunk map')
    const other = { line: 0, map: { version: 3 as const, sources: ['../src/other.ts'], mappings: 'AAAA' } }
    expect(() => indexMapFromSplit([other], layout)).toThrow('the entry file src/index.tsx is not among')
  })
})
