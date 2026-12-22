import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import type { BuildDeps } from '../src/bundle/build'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import type { Context } from '../src/context'
import type { RunResult } from '../src/ship/certs'
import { sessionsDir } from '../src/ship/session'
import { writeStore } from '../src/ship/store'
import type { StreamRunner } from '../src/ship/stream'
import {
  appNetworkSettings,
  findSimBuild,
  overlayManifest,
  SIM_INIT_SCRIPT,
  SIM_PROPERTIES,
  simBuildDir,
  simNetworkConfig,
  type SimBuildInfo,
} from '../src/sim/build'
import { axml } from './fixtures/artifacts/axml'
import { hermesBundle, rnHermes, rnResource, zipOf } from './fixtures/artifacts/make-fixtures'
import { FRAMEWORK_ID, sampleAppCode } from './helpers'
import { fakeRnDeps, installTorqPackage, makeRnApp, RN_ID } from './rn-helpers'

const APP_ID = 'dev-example-app'
const STORE_PASSWORD = 'sim-store-pass-8f3a91c2'
const KEY_PASSWORD = 'sim-key-pass-77d1e0b4'
const UPLOAD_PASSWORD = 'upload-store-pass-5521aa'
const TORQ_SECRET = 'torq-env-secret-9b1c'
const NITRO = { cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }

const work = realpathSync(mkdtempSync(join(tmpdir(), 'torq-sim-build-')))
afterAll(() => rmSync(work, { recursive: true, force: true }))

// ---- A fake Gradle, keytool and java ------------------------------------------------------------------------------

interface GradleCall {
  argv: string[]
  cwd: string
  env: Record<string, string>
  initScript: string
  overlay: string
  network: string
  keystore: string
  keystoreExisted: boolean
}

let gradleCalls: GradleCall[] = []
let stepCalls: string[][] = []
let toolCalls: string[][] = []
let gradleExit = 0
/** Changes what the fake Gradle puts in the APK, as a project that overrides the overlay would. */
let tamper: (metaData: Record<string, string>) => void = () => {}
let apkFrameworkId = RN_ID

const property = (argv: string[], name: string) =>
  argv.find((arg) => arg.startsWith(`-P${name}=`))?.slice(name.length + 3) ?? ''

/** The APK Gradle would make: the overlay's `dev.torq.*` entries over the project's app id. */
async function fakeApk(overlay: string, nitro: boolean): Promise<Uint8Array> {
  const metaData: Record<string, string> = { 'dev.torq.APP_ID': APP_ID }
  for (const [, name, value] of overlay.matchAll(/android:name="(dev\.torq\.[A-Z_]+)" android:value="([^"]*)"/g))
    metaData[name as string] = value as string
  tamper(metaData)
  const manifest = axml({ package: 'dev.example.app', versionName: '2.4.0', versionCode: '45', metaData })
  return zipOf([
    { name: 'AndroidManifest.xml', data: manifest },
    ...(nitro
      ? [{ name: 'assets/main.js', data: await hermesBundle() }]
      : [
          { name: 'assets/torq-binary.json', data: await rnResource('android', { frameworkId: apkFrameworkId }) },
          { name: 'assets/index.android.bundle', data: rnHermes() },
        ]),
  ])
}

const run: StreamRunner = async (argv, options) => {
  if (argv[0] !== './gradlew') {
    stepCalls.push(argv)
    return 0
  }
  const read = (path: string) => readFileSync(path, 'utf8')
  const overlayFile = property(argv, SIM_PROPERTIES.manifest)
  const keystore = property(argv, SIM_PROPERTIES.storeFile)
  const overlay = read(overlayFile)
  gradleCalls.push({
    argv,
    cwd: options.cwd,
    env: options.env,
    initScript: read(argv[argv.indexOf('--init-script') + 1] as string),
    overlay,
    network: read(join(property(argv, SIM_PROPERTIES.res), 'xml/torq_sim_network.xml')),
    keystore,
    keystoreExisted: existsSync(keystore),
  })
  // As a careless build script might: Gradle echoes the password it was given.
  options.onLine(`signing with ${options.env[`ORG_GRADLE_PROJECT_${SIM_PROPERTIES.storePassword}`]}`)
  if (gradleExit !== 0) return gradleExit
  const dir = join(options.cwd, 'app/build/outputs/apk/release')
  mkdirSync(dir, { recursive: true })
  const nitro = argv.some((arg) => arg.startsWith('-PnitroUIAbis='))
  writeFileSync(join(dir, 'app-release.apk'), await fakeApk(overlay, nitro))
  return 0
}

const tool = async (argv: string[]): Promise<RunResult> => {
  toolCalls.push(argv)
  if (argv[1] === '-version') return { code: 0, stdout: '', stderr: 'openjdk version "17.0.9" 2023-10-17' }
  if (argv[1] === '-genkeypair') {
    writeFileSync(argv[argv.indexOf('-keystore') + 1] as string, 'a new key')
    return { code: 0, stdout: '', stderr: '' }
  }
  throw new Error(`unexpected tool ${argv.join(' ')}`)
}

const nitroDeps: BuildDeps = {
  resolve: async () => NITRO,
  split: async () => ({ app: sampleAppCode(), fonts: [] }),
  compile: async () => ({ bytecode: (await hermesBundle()) as Uint8Array<ArrayBuffer> }),
}

const cliDeps = (): CliDeps => ({
  ...realCliDeps,
  build: nitroDeps,
  rnBuild: fakeRnDeps().deps,
  ship: { run, tool, setupWarnings: async () => [] },
})

beforeEach(() => {
  gradleCalls = []
  stepCalls = []
  toolCalls = []
  gradleExit = 0
  tamper = () => {}
  apkFrameworkId = RN_ID
})

// ---- Projects -----------------------------------------------------------------------------------------------------

interface Project {
  root: string
  tmp: string
  env: Record<string, string | undefined>
}

const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication" android:usesCleartextTraffic="\${usesCleartextTraffic}">
  </application>
</manifest>
`

let counter = 0
async function project(
  options: {
    framework?: 'react-native' | 'expo' | 'nitro-ui'
    torq?: Record<string, unknown>
    debugKeystore?: boolean
    manifest?: string
  } = {},
): Promise<Project> {
  const framework = options.framework ?? 'react-native'
  const base = join(work, String(counter++))
  const tmp = join(base, 'tmp')
  const sdk = join(base, 'sdk')
  mkdirSync(tmp, { recursive: true })
  mkdirSync(sdk, { recursive: true })
  let root: string
  if (framework === 'nitro-ui') {
    root = join(base, 'app')
    mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(root, 'node_modules/.bin/nitro-ui'), '#!/bin/sh\n')
    writeFileSync(join(root, 'app.json'), JSON.stringify({ name: 'App' }))
    writeFileSync(join(root, 'torq.json'), JSON.stringify({ ...config(), ...options.torq }))
  } else {
    root = await makeRnApp({ ...config(), framework: 'react-native', ...options.torq }, { expo: framework === 'expo' })
    await installTorqPackage(root)
    if (framework === 'expo') {
      for (const name of ['expo', '@expo/cli']) {
        mkdirSync(join(root, 'node_modules', name), { recursive: true })
        writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
        writeFileSync(join(root, 'node_modules', name, 'index.js'), '')
      }
    }
  }
  mkdirSync(join(root, 'android/app/src/main'), { recursive: true })
  writeFileSync(join(root, 'android/gradlew'), '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(join(root, 'android/app/src/main/AndroidManifest.xml'), options.manifest ?? MANIFEST)
  if (options.debugKeystore !== false) writeFileSync(join(root, 'android/app/debug.keystore'), 'debug key')
  return {
    root,
    tmp,
    env: {
      TORQ_EXPERIMENTAL_SIM: '1',
      TORQ_SECRET_TOKEN: TORQ_SECRET,
      PATH: '/usr/bin',
      HOME: tmp,
      TMPDIR: tmp,
      ANDROID_HOME: sdk,
    },
  }
}

const config = () => ({
  appId: APP_ID,
  channel: 'production',
  server: 'https://torq.example.com',
  workerName: 'torq',
  signedAnswers: true,
})

interface Run {
  code: number
  out: string
  err: string
}

async function torq(p: Project, argv: string[], env = p.env): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const ctx: Context = {
    cwd: p.root,
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    // A sim build talks to no server.
    fetch: (() => Promise.reject(new Error('no request expected'))) as unknown as typeof fetch,
    readStdin: () => Promise.reject(new Error('no stdin')),
    readSecret: () => Promise.reject(new Error('no prompt')),
  }
  const code = await runCli(argv, ctx, cliDeps())
  return { code, out: out.join('\n'), err: err.join('\n') }
}

const buildsDir = (p: Project) => join(p.root, '.torq/sim/builds')
const builds = (p: Project) => (existsSync(buildsDir(p)) ? readdirSync(buildsDir(p)) : [])
const record = (dir: string) => JSON.parse(readFileSync(join(dir, 'sim.json'), 'utf8')) as SimBuildInfo
const leftovers = (p: Project) => [
  ...readdirSync(p.tmp).filter((name) => name.startsWith('torq-session-')),
  ...(existsSync(sessionsDir(p.env)) ? readdirSync(sessionsDir(p.env)) : []),
]

/** Nothing printed holds the private key, whole or any line of it. */
function expectNoKey(info: SimBuildInfo, ...texts: string[]) {
  expect(info.privateKey).toContain('BEGIN PRIVATE KEY')
  const lines = info.privateKey.split('\n').filter((line) => line.length > 10 && !line.startsWith('-----'))
  for (const text of texts) {
    expect(text).not.toContain('BEGIN PRIVATE KEY')
    for (const line of lines) expect(text).not.toContain(line)
  }
}

// ---- The command --------------------------------------------------------------------------------------------------

describe('torq sim build', () => {
  test('makes app.apk and sim.json with exactly the documented Gradle call', async () => {
    const p = await project()
    const got = await torq(p, ['sim', 'build'])
    expect(got.code, got.err).toBe(0)
    const dir = simBuildDir(p.root, RN_ID, 'x86_64')
    expect(dir).toBe(join(buildsDir(p), `${'c'.repeat(12)}-x86_64`))
    expect(builds(p)).toEqual([`${'c'.repeat(12)}-x86_64`])

    const [call] = gradleCalls as [GradleCall]
    const script = call.argv[4] as string
    const temporary = join(script, '..')
    expect(call.argv).toEqual([
      './gradlew',
      ':app:assembleRelease',
      '--no-daemon',
      '--init-script',
      script,
      `-PtorqSimStoreFile=${join(p.root, 'android/app/debug.keystore')}`,
      '-PtorqSimKeyAlias=androiddebugkey',
      `-PtorqSimManifest=${join(temporary, 'AndroidManifest.xml')}`,
      `-PtorqSimRes=${join(temporary, 'res')}`,
      '-PreactNativeArchitectures=x86_64',
    ])
    expect(call.cwd).toBe(join(p.root, 'android'))
    expect(temporary).toStartWith(join(p.tmp, 'torq-session-'))
    expect(call.initScript).toBe(SIM_INIT_SCRIPT)
    // Nothing stays where a release APK goes.
    expect(readdirSync(join(p.root, 'android/app/build/outputs/apk/release'))).toEqual([])
    expect(call.env.ORG_GRADLE_PROJECT_torqSimStorePassword).toBe('android')
    expect(call.env.ORG_GRADLE_PROJECT_torqSimKeyPassword).toBe('android')
    for (const name of Object.keys(call.env)) expect(name).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/)
    expect(Object.keys(call.env).filter((name) => name.startsWith('TORQ_'))).toEqual([])
    expect(Object.values(call.env)).not.toContain(TORQ_SECRET)

    const info = record(dir)
    expect(info).toEqual({
      v: 1,
      appId: APP_ID,
      applicationId: 'dev.example.app',
      framework: 'react-native',
      frameworkId: RN_ID,
      abi: 'x86_64',
      apkSha256: await sha256Hex(new Uint8Array(readFileSync(join(dir, 'app.apk')))),
      commit: null,
      dirty: false,
      codeSha256: info.codeSha256,
      versionName: '2.4.0',
      versionCode: 45,
      publicKey: info.publicKey,
      privateKey: info.privateKey,
      madeAt: info.madeAt,
      torqVersion: 'dev',
    })
    expect(info.codeSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(info.publicKey).toMatch(/^[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}$/)
    expect(statSync(join(dir, 'sim.json')).mode & 0o777).toBe(0o600)

    // Gradle got the public key in the overlay, and never the private one.
    expect(call.overlay).toBe(overlayManifest(info.publicKey))
    expect(call.network).toBe(simNetworkConfig({ own: null, clearText: false }))
    expectNoKey(info, got.out, got.err, call.argv.join(' '), Object.values(call.env).join(' '), call.overlay)
    expect(got.out).toContain(`Built the sim build in ${dir}`)
    expect(got.out).toContain('dev.example.app 2.4.0 (45), x86_64, framework id cccccc…')
    expect(got.out).toContain("signed with the project's debug keystore")
    expect(leftovers(p)).toEqual([])
    expect((await findSimBuild(p.root, RN_ID, 'x86_64'))?.apk).toBe(join(dir, 'app.apk'))
  })

  test('an Expo app is prebuilt first, then built the same way', async () => {
    const p = await project({ framework: 'expo' })
    const got = await torq(p, ['sim', 'build', '--abi', 'arm64-v8a'])
    expect(got.code, got.err).toBe(0)
    expect(stepCalls.map((argv) => argv.slice(2))).toEqual([
      ['prebuild', '--clean', '--no-install', '--platform', 'android'],
    ])
    expect(gradleCalls[0]?.argv.at(-1)).toBe('-PreactNativeArchitectures=arm64-v8a')
    expect(builds(p)).toEqual([`${'c'.repeat(12)}-arm64-v8a`])
  })

  test('a NitroUI app is prepared, built with -PnitroUIAbis and proved by its embedded bundle', async () => {
    const p = await project({ framework: 'nitro-ui' })
    const got = await torq(p, ['sim', 'build'])
    expect(got.code, got.err).toBe(0)
    expect(stepCalls).toEqual([[join(p.root, 'node_modules/.bin/nitro-ui'), 'prepare']])
    expect(gradleCalls[0]?.argv.slice(1, 3)).toEqual([':app:assembleRelease', '--no-daemon'])
    expect(gradleCalls[0]?.argv.at(-1)).toBe('-PnitroUIAbis=x86_64')
    const info = record(simBuildDir(p.root, FRAMEWORK_ID, 'x86_64'))
    expect(info).toMatchObject({ framework: 'nitro-ui', frameworkId: FRAMEWORK_ID })
    expect(info.codeSha256).toBe(await sha256Hex(sampleAppCode()))
  })

  test('a matching build is reused, and a broken one is built again', async () => {
    const p = await project()
    await torq(p, ['sim', 'build'])
    const dir = simBuildDir(p.root, RN_ID, 'x86_64')
    const first = record(dir)

    const again = await torq(p, ['sim', 'build'])
    expect(again.code, again.err).toBe(0)
    expect(again.out).toContain(`already exists, so nothing was built: ${dir}`)
    expect(gradleCalls).toHaveLength(1)
    expectNoKey(first, again.out, again.err)

    writeFileSync(join(dir, 'app.apk'), 'cut short')
    expect(await findSimBuild(p.root, RN_ID, 'x86_64')).toBeNull()
    const rebuilt = await torq(p, ['sim', 'build'])
    expect(rebuilt.code, rebuilt.err).toBe(0)
    expect(rebuilt.err).toContain('is broken (app.apk is not the one it names), so it is built again')
    expect(gradleCalls).toHaveLength(2)
    expect(record(dir).publicKey).not.toBe(first.publicKey)
    expect(builds(p)).toEqual([`${'c'.repeat(12)}-x86_64`])

    writeFileSync(join(dir, 'sim.json'), '{')
    expect((await torq(p, ['sim', 'build'])).err).toContain('sim.json is missing or not JSON')
    expect(gradleCalls).toHaveLength(3)
  })

  test('--out also puts the build there, built or reused', async () => {
    const p = await project()
    const built = await torq(p, ['sim', 'build', '--out', 'sim-build'])
    expect(built.code, built.err).toBe(0)
    const out = join(p.root, 'sim-build')
    expect(built.out).toContain(`Built the sim build in ${out}`)
    expect(readdirSync(out).sort()).toEqual(['app.apk', 'sim.json'])
    expect(record(out)).toEqual(record(simBuildDir(p.root, RN_ID, 'x86_64')))
    expect(statSync(join(out, 'sim.json')).mode & 0o777).toBe(0o600)

    const reused = await torq(p, ['sim', 'build', '--out', 'other'])
    expect(reused.code, reused.err).toBe(0)
    expect(readdirSync(join(p.root, 'other')).sort()).toEqual(['app.apk', 'sim.json'])
    expect(gradleCalls).toHaveLength(1)
  })

  test.each([
    ['react-native', RN_ID],
    ['nitro-ui', FRAMEWORK_ID],
  ] as const)('--key-only prints the %s cache key and builds nothing', async (framework, id) => {
    const p = await project({ framework })
    const got = await torq(p, ['sim', 'build', '--key-only', '--abi', 'arm64-v8a'])
    expect(got.code, got.err).toBe(0)
    expect(got.out).toBe(`${id}-arm64-v8a`)
    expect([...gradleCalls, ...stepCalls, ...toolCalls]).toEqual([])
    expect(existsSync(join(p.root, '.torq'))).toBe(false)
  })

  test('another ABI is refused', async () => {
    const p = await project()
    const got = await torq(p, ['sim', 'build', '--abi', 'armeabi-v7a'])
    expect(got.code).toBe(1)
    expect(got.err).toContain('--abi must be x86_64 or arm64-v8a')
    expect(gradleCalls).toEqual([])
  })

  test('without the switch the group is an unknown command', async () => {
    const p = await project()
    const got = await torq(p, ['sim', 'build'], { ...p.env, TORQ_EXPERIMENTAL_SIM: undefined })
    expect(got.code).toBe(1)
    expect(got.err).toBe('torq: unknown command "sim". Run `torq --help`')
    expect(gradleCalls).toEqual([])
  })

  test("the app's own network config is copied with one more rule", async () => {
    const p = await project({
      manifest: MANIFEST.replace('<application', '<application android:networkSecurityConfig="@xml/app_network"'),
    })
    const missing = await torq(p, ['sim', 'build'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('android/app/src/main/res/xml/app_network.xml does not exist')
    expect(gradleCalls).toEqual([])

    mkdirSync(join(p.root, 'android/app/src/main/res/xml'), { recursive: true })
    const own =
      '<network-security-config>\n  <domain-config><domain>legacy.example.com</domain></domain-config>\n</network-security-config>\n'
    writeFileSync(join(p.root, 'android/app/src/main/res/xml/app_network.xml'), own)
    const got = await torq(p, ['sim', 'build'])
    expect(got.code, got.err).toBe(0)
    expect(gradleCalls[0]?.network).toBe(simNetworkConfig({ own, clearText: false }))
    // The project's file is as it was.
    expect(readFileSync(join(p.root, 'android/app/src/main/res/xml/app_network.xml'), 'utf8')).toBe(own)
  })

  test('an app that allows clear text everywhere keeps doing so', async () => {
    const p = await project({
      manifest: MANIFEST.replace('"${usesCleartextTraffic}"', '"true"'),
    })
    const got = await torq(p, ['sim', 'build'])
    expect(got.code, got.err).toBe(0)
    expect(gradleCalls[0]?.network).toContain('<base-config cleartextTrafficPermitted="true" />')
  })

  test.each([
    ['the app id', (m: Record<string, string>) => (m['dev.torq.APP_ID'] = 'another-app')],
    ['the channel', (m: Record<string, string>) => (m['dev.torq.CHANNEL'] = 'production')],
    ['the server', (m: Record<string, string>) => (m['dev.torq.SERVER'] = 'https://torq.example.com')],
    ['the public key', (m: Record<string, string>) => (m['dev.torq.PUBLIC_KEYS'] += ',0123abcd:b3RoZXI=')],
    ['signed answers', (m: Record<string, string>) => (m['dev.torq.SIGNED_ANSWERS'] = 'true')],
    ['the SIM marker', (m: Record<string, string>) => delete m['dev.torq.SIM']],
  ])('an APK with the wrong %s is refused and not kept', async (name, change) => {
    const p = await project()
    tamper = (metaData) => void change(metaData)
    const got = await torq(p, ['sim', 'build'])
    expect(got.code).toBe(1)
    expect(got.err).toContain(`not the sim build that was asked for: wrong ${name}`)
    expect(builds(p)).toEqual([])
    expect(leftovers(p)).toEqual([])
  })

  test("a React Native APK with another framework id than the checkout's is refused", async () => {
    const p = await project()
    apkFrameworkId = 'd'.repeat(64)
    const got = await torq(p, ['sim', 'build'])
    expect(got.code).toBe(1)
    expect(got.err).toContain("the APK's framework id (dddddddddddd) is not this checkout's (cccccccccccc)")
    expect(builds(p)).toEqual([])
  })

  test('a failed Gradle run leaves no build and no temporary folder', async () => {
    const p = await project()
    gradleExit = 3
    const got = await torq(p, ['sim', 'build'])
    expect(got.code).toBe(1)
    expect(got.err).toContain('Gradle failed (exit 3)')
    expect(builds(p)).toEqual([])
    expect(leftovers(p)).toEqual([])
  })
})

describe('the keystore of a sim build', () => {
  const named = { sim: { keystore: 'keys/sim.jks', alias: 'team' } }

  test("torq.json's comes first, with its passwords only in Gradle's environment", async () => {
    const p = await project({ torq: named })
    mkdirSync(join(p.root, 'keys'))
    writeFileSync(join(p.root, 'keys/sim.jks'), 'team key')
    const env = { ...p.env, TORQ_SIM_STORE_PASSWORD: STORE_PASSWORD, TORQ_SIM_KEY_PASSWORD: KEY_PASSWORD }
    const got = await torq(p, ['sim', 'build'], env)
    expect(got.code, got.err).toBe(0)
    const [call] = gradleCalls as [GradleCall]
    expect(call.keystore).toBe(join(p.root, 'keys/sim.jks'))
    expect(call.argv).toContain('-PtorqSimKeyAlias=team')
    expect(call.env.ORG_GRADLE_PROJECT_torqSimStorePassword).toBe(STORE_PASSWORD)
    expect(call.env.ORG_GRADLE_PROJECT_torqSimKeyPassword).toBe(KEY_PASSWORD)
    expect(call.argv.join(' ')).not.toContain(STORE_PASSWORD)
    expect(call.argv.join(' ')).not.toContain(KEY_PASSWORD)
    expect(call.initScript).not.toContain(STORE_PASSWORD)
    // Gradle echoed one, and it was masked.
    expect(got.err).toContain('signing with ***')
    for (const text of [got.out, got.err]) {
      expect(text).not.toContain(STORE_PASSWORD)
      expect(text).not.toContain(KEY_PASSWORD)
    }
    expect(got.out).toContain("signed with torq.json's sim.keystore")
  })

  test.each([
    ['no file', {}, 'sim.keystore keys/sim.jks does not exist'],
    ['no store password', { file: true }, 'set TORQ_SIM_STORE_PASSWORD'],
    ['no key password', { file: true, store: true }, 'set TORQ_SIM_KEY_PASSWORD'],
  ])('%s: refused before Gradle, never falling back to another key', async (_name, have, message) => {
    const p = await project({ torq: named })
    if ('file' in have) {
      mkdirSync(join(p.root, 'keys'))
      writeFileSync(join(p.root, 'keys/sim.jks'), 'team key')
    }
    const got = await torq(p, ['sim', 'build'], {
      ...p.env,
      ...('store' in have ? { TORQ_SIM_STORE_PASSWORD: STORE_PASSWORD } : {}),
    })
    expect(got.code).toBe(1)
    expect(got.err).toContain(message)
    expect(gradleCalls).toEqual([])
    expect(leftovers(p)).toEqual([])
  })

  test('then the debug keystore, then a new key in the temporary folder', async () => {
    const debug = await project()
    await torq(debug, ['sim', 'build'])
    expect(gradleCalls[0]?.keystore).toBe(join(debug.root, 'android/app/debug.keystore'))
    expect(toolCalls.some((argv) => argv[1] === '-genkeypair')).toBe(false)

    const none = await project({ debugKeystore: false })
    const got = await torq(none, ['sim', 'build'])
    expect(got.code, got.err).toBe(0)
    const call = gradleCalls[1] as GradleCall
    expect(call.keystore).toBe(join(call.argv[4] as string, '..', 'sim.keystore'))
    expect(call.keystoreExisted).toBe(true)
    expect(existsSync(call.keystore)).toBe(false)
    const keytool = toolCalls.find((argv) => argv[1] === '-genkeypair') as string[]
    expect(keytool[0]).toBe('keytool')
    expect(keytool).toContain('androiddebugkey')
    expect(got.out).toContain('signed with a key made for this build')
  })

  test('the upload key is never read', async () => {
    const p = await project({ debugKeystore: false })
    await writeStore(p.root, 'android', {
      'upload.jks': Buffer.from('upload keystore bytes'),
      'upload.json': JSON.stringify({ alias: 'upload', storePassword: UPLOAD_PASSWORD }),
    })
    const store = join(p.root, '.torq/store/android')
    // Reading either file would now fail, and so would a TORQ_STORE_ANDROID that is not one.
    for (const name of readdirSync(store)) chmodSync(join(store, name), 0o000)
    const got = await torq(p, ['sim', 'build'], { ...p.env, TORQ_STORE_ANDROID: 'not a store' })
    expect(got.code, got.err).toBe(0)
    const [call] = gradleCalls as [GradleCall]
    expect(`${call.argv.join(' ')} ${Object.values(call.env).join(' ')}`).not.toContain(store)
    expect(Object.values(call.env)).not.toContain(UPLOAD_PASSWORD)
    expect(call.env.TORQ_STORE_ANDROID).toBeUndefined()
  })
})

// ---- The overlay --------------------------------------------------------------------------------------------------

describe('the overlay', () => {
  test('replaces every dev.torq value a sim build changes and marks the build', () => {
    expect(overlayManifest('0123abcd:c2ltLWtleQ==')).toBe(`<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">
  <application android:networkSecurityConfig="@xml/torq_sim_network" tools:replace="android:networkSecurityConfig">
    <meta-data android:name="dev.torq.SERVER" android:value="http://127.0.0.1:47187" tools:replace="android:value" />
    <meta-data android:name="dev.torq.CHANNEL" android:value="torq-sim" tools:replace="android:value" />
    <meta-data android:name="dev.torq.PUBLIC_KEYS" android:value="0123abcd:c2ltLWtleQ==" tools:replace="android:value" />
    <meta-data android:name="dev.torq.SIGNED_ANSWERS" android:value="false" tools:replace="android:value" />
    <meta-data android:name="dev.torq.SIM" android:value="true" />
  </application>
</manifest>
`)
  })

  test('the init script takes every value from a property', () => {
    for (const name of Object.values(SIM_PROPERTIES)) expect(SIM_INIT_SCRIPT).toContain(`prop('${name}')`)
    expect(SIM_INIT_SCRIPT).toContain('variant.sources.manifests.addStaticManifestFile(')
    expect(SIM_INIT_SCRIPT).toContain('variant.sources.res.addStaticSourceDirectory(')
    expect(SIM_INIT_SCRIPT).toContain('components.finalizeDsl(')
    expect(SIM_INIT_SCRIPT).not.toContain('/Users/')
  })

  const RULE = `  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
`

  test('an app with no network config gets one with the loopback rule only', () => {
    expect(simNetworkConfig({ own: null, clearText: false })).toBe(
      `<?xml version="1.0" encoding="utf-8"?>\n<network-security-config>\n${RULE}</network-security-config>\n`,
    )
  })

  test('clear text everywhere stays, as a base rule', () => {
    expect(simNetworkConfig({ own: null, clearText: true })).toBe(
      `<?xml version="1.0" encoding="utf-8"?>\n<network-security-config>\n  <base-config cleartextTrafficPermitted="true" />\n${RULE}</network-security-config>\n`,
    )
  })

  test("the app's own config keeps its rules and gains one; its clear text flag changes nothing", () => {
    const own = `<network-security-config>
  <!-- <domain>127.0.0.1</domain> </network-security-config> -->
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="true">legacy.example.com</domain>
  </domain-config>
</network-security-config>
`
    // The comment is gone, so nothing in it is read, and the app's own rules are as they were.
    expect(simNetworkConfig({ own, clearText: true })).toBe(`<network-security-config>
  \n  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="true">legacy.example.com</domain>
  </domain-config>
${RULE}</network-security-config>
`)
  })

  test('a rule of the app that already allows 127.0.0.1 is left alone, since a domain may appear once', () => {
    const own = `<network-security-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="true">localhost</domain>
    <domain>127.0.0.1</domain>
  </domain-config>
</network-security-config>
`
    expect(simNetworkConfig({ own, clearText: false })).toBe(own)
  })

  test('a rule that refuses clear text to 127.0.0.1 is named, not overwritten', () => {
    const own =
      '<network-security-config><domain-config><domain>127.0.0.1</domain></domain-config></network-security-config>'
    expect(() => simNetworkConfig({ own, clearText: false })).toThrow(/rule for 127\.0\.0\.1/)
    expect(() => simNetworkConfig({ own: '<network-security-config />', clearText: false })).toThrow(/to add to/)
  })

  test('reads what the main manifest says about the network', () => {
    expect(appNetworkSettings(MANIFEST)).toEqual({ resource: null, clearText: false })
    const named = `<manifest>
  <!-- <application android:usesCleartextTraffic="true"> -->
  <application android:label="a > b" android:networkSecurityConfig="@xml/net_1" />
</manifest>`
    expect(appNetworkSettings(named)).toEqual({ resource: 'net_1', clearText: false })
    expect(() => appNetworkSettings('<application android:networkSecurityConfig="${config}">')).toThrow(
      /cannot find as a file/,
    )
  })
})
