import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { compileModsAsync, XML } from 'expo/config-plugins'
import { androidManifestBlock, infoPlistBlock, rnGradleLine } from '../../torq-cli/src/native-blocks'
import type { TorqConfig } from '../../torq-cli/src/config'
import withTorq from '../plugin/src/withTorq'

// `@expo/plist` is Expo's own dependency, so it is found from `expo/config-plugins` and not from this package.
const requireHere = createRequire(import.meta.url)
const requireFromExpo = createRequire(
  createRequire(requireHere.resolve('expo/config-plugins')).resolve('@expo/config-plugins'),
)
const plist = (requireFromExpo('@expo/plist') as { default: { parse(xml: string): Record<string, unknown> } }).default

type ExpoConfig = Parameters<typeof withTorq>[0]

const PACKAGE = resolve(import.meta.dir, '..')
const FIXTURES = join(import.meta.dir, 'fixtures')
const SDKS = ['expo-58', 'expo-59'] as const
const UPDATE = process.env.TORQ_UPDATE_EXPECTED === '1'
const FILES = [
  'ios/HelloWorld/AppDelegate.swift',
  'ios/HelloWorld/Info.plist',
  'ios/HelloWorld.xcodeproj/project.pbxproj',
  'android/app/build.gradle',
  'android/app/src/main/AndroidManifest.xml',
  'android/app/src/main/java/com/helloworld/MainApplication.kt',
]

const KEY_A = '0a1b2c3d:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaaaa'
const KEY_B = '4e5f6a7b:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEbbbb'
const TORQ_JSON = {
  appId: 'hello-world',
  channel: 'production',
  server: 'https://torq.example.com/',
  workerName: 'torq-hello-world',
  publicKeys: [KEY_A, KEY_B],
}

const made: string[] = []
afterAll(async () => {
  await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })))
})

interface AppOptions {
  /** `null` writes no `torq.json`. */
  torq?: Record<string, unknown> | null
  /** Files under `.torq/`. */
  torqFiles?: Record<string, string>
  dependencies?: Record<string, string>
}

/** A copy of one fixture as an app folder: the native files, `package.json`, `torq.json` and `.torq/`. */
async function makeApp(sdk: string, options: AppOptions = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'torq-plugin-'))
  made.push(root)
  for (const file of FILES) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await cp(join(FIXTURES, sdk, file), join(root, file))
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: options.dependencies ?? {} }))
  const torq = options.torq === undefined ? TORQ_JSON : options.torq
  if (torq !== null) await writeFile(join(root, 'torq.json'), JSON.stringify(torq))
  for (const [name, text] of Object.entries(options.torqFiles ?? {})) {
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq', name), text)
  }
  return root
}

function appConfig(root: string): ExpoConfig {
  return {
    name: 'HelloWorld',
    slug: 'hello-world',
    ios: { bundleIdentifier: 'com.helloworld' },
    android: { package: 'com.helloworld' },
    _internal: { projectRoot: root },
  } as ExpoConfig
}

/** Runs the plugin `times` times over the app's folder, as `expo prebuild` does, and writes the files back. */
async function prebuild(root: string, times = 1): Promise<void> {
  let config = appConfig(root)
  for (let i = 0; i < times; i++) config = withTorq(config)
  await compileModsAsync(config, { projectRoot: root, platforms: ['ios', 'android'], assertMissingModProviders: false })
}

const read = (root: string, file: string) => readFile(join(root, file), 'utf8')

describe('output', () => {
  for (const sdk of SDKS) {
    test(`${sdk}: equals the checked-in expected files`, async () => {
      const root = await makeApp(sdk)
      await prebuild(root)
      for (const file of FILES) {
        const expected = join(FIXTURES, sdk, 'expected', file)
        if (UPDATE) {
          await mkdir(dirname(expected), { recursive: true })
          await writeFile(expected, await read(root, file))
        }
        expect(await read(root, file)).toBe(await readFile(expected, 'utf8'))
      }
    })

    test(`${sdk}: the Release path asks Torq first and keeps the embedded bundle`, async () => {
      const root = await makeApp(sdk)
      await prebuild(root)
      const delegate = await read(root, 'ios/HelloWorld/AppDelegate.swift')
      expect(delegate).toContain('import ReactNativeTorqLoader')
      expect(delegate).toContain('if let url = Torq.bundleURL() { return url }')
      expect(delegate).toContain('Bundle.main.url(forResource: "main", withExtension: "jsbundle")')
      expect(delegate.indexOf('Torq.bundleURL()')).toBeLessThan(delegate.indexOf('Bundle.main.url'))
      const application = await read(root, 'android/app/src/main/java/com/helloworld/MainApplication.kt')
      expect(application).toContain(
        'jsBundleFilePath = com.margelo.nitro.torq.reactnative.Torq.jsBundleFile(applicationContext),',
      )
    })
  }
})

describe('applying twice', () => {
  for (const sdk of SDKS) {
    test(`${sdk}: two plugins in one run equal one`, async () => {
      const once = await makeApp(sdk)
      const twice = await makeApp(sdk)
      await prebuild(once, 1)
      await prebuild(twice, 2)
      for (const file of FILES) expect(await read(twice, file)).toBe(await read(once, file))
    })

    test(`${sdk}: a second prebuild over the first one's files changes nothing`, async () => {
      const root = await makeApp(sdk)
      await prebuild(root)
      const first = await Promise.all(FILES.map((file) => read(root, file)))
      await prebuild(root)
      expect(await Promise.all(FILES.map((file) => read(root, file)))).toEqual(first)
    })
  }

  test('the check phase is in the app target once, last, with the same uuid each time', async () => {
    const a = await makeApp('expo-59')
    const b = await makeApp('expo-59')
    await prebuild(a, 2)
    await prebuild(b)
    const project = await read(a, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    expect(project.match(/name = "Torq: check identity resource";/g)).toHaveLength(1)
    const phases = /buildPhases = \(([^)]*)\)/.exec(
      project.slice(project.indexOf('13B07F861A680F5B00A75B9A /* HelloWorld */')),
    )
    const lines = (phases?.[1] ?? '').trim().split('\n')
    expect(lines.at(-1)).toContain('Torq: check identity resource')
    expect(lines.at(-2)).toContain('[CP] Copy Pods Resources')
    expect(project).toBe(await read(b, 'ios/HelloWorld.xcodeproj/project.pbxproj'))
  })
})

describe('the Gradle asset index', () => {
  test('the line goes in once, right after the react plugin, however many prebuilds run', async () => {
    const root = await makeApp('expo-59')
    await prebuild(root, 2)
    await prebuild(root)
    const gradle = await read(root, 'android/app/build.gradle')
    expect(gradle.match(/torq-assets\.gradle/g)).toHaveLength(1)
    expect(gradle.match(/react-native-torq: asset index/g)).toHaveLength(1)
    const lines = gradle.split('\n')
    const at = lines.findIndex((line) => line.includes('apply plugin: "com.facebook.react"'))
    expect(lines[at + 1]).toContain('@generated begin react-native-torq-assets')
    expect(gradle).toContain(rnGradleLine())
  })

  test('an app/build.gradle without the react plugin line is refused', async () => {
    const root = await makeApp('expo-59')
    const file = 'android/app/build.gradle'
    await writeFile(join(root, file), (await read(root, file)).replace('apply plugin: "com.facebook.react"', ''))
    await expect(prebuild(root)).rejects.toThrow('cannot find "apply plugin: "com.facebook.react"" in build.gradle')
  })
})

describe('the config blocks', () => {
  const variants: Array<{ label: string; torq: Record<string, unknown>; files?: Record<string, string> }> = [
    { label: 'keys from torq.json', torq: TORQ_JSON },
    {
      label: 'keys from torq.json, signed answers',
      torq: { ...TORQ_JSON, signedAnswers: true, minStatementSeq: 7 },
    },
    {
      label: 'keys from .torq/ without publicKeys',
      torq: { ...TORQ_JSON, publicKeys: undefined },
      files: { 'public-key.txt': `${KEY_A}\n`, 'backup-public-key.txt': `${KEY_B}\n` },
    },
  ]
  for (const variant of variants) {
    test(variant.label, async () => {
      const root = await makeApp('expo-59', { torq: variant.torq, torqFiles: variant.files })
      await prebuild(root)
      const config = { ...variant.torq, server: 'https://torq.example.com' } as unknown as TorqConfig
      const keys = [KEY_A, KEY_B]

      const printed = plist.parse(
        `<plist><dict>${infoPlistBlock(config, config.server as string, keys)}</dict></plist>`,
      )
      const info = plist.parse(await read(root, 'ios/HelloWorld/Info.plist'))
      expect(info.Torq).toEqual(printed.Torq as never)

      const wrapped = (await XML.parseXMLAsync(
        `<root>${androidManifestBlock(config, config.server as string, keys)}</root>`,
      )) as { root: { 'meta-data': unknown[] } }
      const manifest = (await XML.parseXMLAsync(await read(root, 'android/app/src/main/AndroidManifest.xml'))) as {
        manifest: { application: Array<{ 'meta-data'?: Array<{ $: { 'android:name': string } }> }> }
      }
      const torqItems = (manifest.manifest.application[0]?.['meta-data'] ?? []).filter((item) =>
        item.$['android:name'].startsWith('dev.torq.'),
      )
      // Expo sorts the manifest's meta-data by name, so the order is not compared.
      const byName = (a: { $: { 'android:name': string } }, b: { $: { 'android:name': string } }) =>
        a.$['android:name'].localeCompare(b.$['android:name'])
      expect([...torqItems].sort(byName)).toEqual([...(wrapped.root['meta-data'] as typeof torqItems)].sort(byName))
    })
  }
})

describe('refusals', () => {
  const run = async (options: AppOptions, sdk = 'expo-59') => {
    const root = await makeApp(sdk, options)
    return prebuild(root)
  }

  test('another update system (R16)', async () => {
    await expect(run({ dependencies: { 'expo-updates': '~1.0.0' } })).rejects.toThrow(
      'react-native-torq: this project uses expo-updates. Remove it first: two update systems would both choose the bundle.',
    )
    await expect(run({ dependencies: { '@revopush/react-native-code-push': '1.0.0' } })).rejects.toThrow(
      'react-native-torq: this project uses @revopush/react-native-code-push. Remove it first',
    )
  })

  test('no torq.json', async () => {
    await expect(run({ torq: null })).rejects.toThrow('react-native-torq: torq.json not found. Run "torq init" first.')
  })

  test('no server', async () => {
    await expect(run({ torq: { ...TORQ_JSON, server: null } })).rejects.toThrow(
      'react-native-torq: torq.json has no server yet. Run "torq deploy" first.',
    )
  })

  test('no public keys', async () => {
    await expect(run({ torq: { ...TORQ_JSON, publicKeys: undefined } })).rejects.toThrow(
      'react-native-torq: no public keys. Commit torq.json with "publicKeys" (torq init writes it), or prebuild where .torq/public-key.txt exists.',
    )
  })

  test('an anchor that is not in the file', async () => {
    const supported = 'Supported: Expo SDK 58 and 59.'
    const cases: Array<[string, string, string, string]> = [
      [
        'ios/HelloWorld/AppDelegate.swift',
        'override func bundleURL() -> URL? {',
        'func other() {',
        'AppDelegate.swift',
      ],
      ['ios/HelloWorld/AppDelegate.swift', 'import React\n', '', 'AppDelegate.swift'],
      [
        'android/app/src/main/java/com/helloworld/MainApplication.kt',
        'getDefaultReactHost(',
        'start(',
        'MainApplication.kt',
      ],
    ]
    for (const [file, from, to, name] of cases) {
      const root = await makeApp('expo-59')
      await writeFile(join(root, file), (await read(root, file)).replace(from, to))
      const anchor = from.trim().replace(/^import React$/, 'import React')
      await expect(prebuild(root)).rejects.toThrow(
        `react-native-torq: cannot find "${anchor}" in ${name}. ${supported}`,
      )
    }
  })
})

describe('Expo finds the plugin', () => {
  test('require.resolve("react-native-torq/app.plugin.js") works from an app', async () => {
    const app = await mkdtemp(join(tmpdir(), 'torq-plugin-app-'))
    made.push(app)
    await mkdir(join(app, 'node_modules'), { recursive: true })
    await symlink(PACKAGE, join(app, 'node_modules/react-native-torq'), 'dir')
    await writeFile(join(app, 'package.json'), '{"name":"app"}')
    const resolved = createRequire(join(app, 'package.json')).resolve('react-native-torq/app.plugin.js')
    expect(resolved.endsWith('app.plugin.js')).toBe(true)
  })
})
