import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DashBinary, RegisterBinaryRequest } from 'torq-protocol'
import { ENGINE, type Source } from 'torq-rn-fingerprint'
import type { BuildDeps } from '../src/bundle/build'
import type { SplitRequest } from '../src/bundle/split'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import type { ShipBuildDeps } from '../src/commands/build'
import type { Context } from '../src/context'
import type { RunResult } from '../src/ship/certs'
import { setupWarnings } from '../src/bundle/rn/setup'
import { prepareProject, projectSteps } from '../src/ship/project'
import { sessionsDir } from '../src/ship/session'
import { packStore, writeStore } from '../src/ship/store'
import { ACCESS_TOKEN, fakePlay } from './play-fake'
import { hermesBundle, rnHermes, rnResource, zipOf } from './fixtures/artifacts/make-fixtures'
import { sampleAppCode } from './helpers'
import { fakeRnDeps, installTorqPackage, makeRnApp, RENDERS_PROVIDER_CODE, RN_ID } from './rn-helpers'

const APP_ID = 'dev-example-app'
const ADMIN = 'admin-token-value-1234567890'
const STORE_PASSWORD = 'store-pass-8f3a91c2'
const KEY_PASSWORD = 'key-pass-77d1e0b4'
const TORQ_SECRET = 'torq-env-secret-5521aa'
const SIGNER = 'ab'.repeat(32)
const SIGNER_COLONS = SIGNER.match(/../g)!.join(':').toUpperCase()
const SOURCES: Source[] = [
  { type: 'dir', id: 'android', hash: '1'.repeat(64) },
  { type: 'package', id: 'node_modules/react-native/package.json', hash: '2'.repeat(64) },
]

const work = realpathSync(mkdtempSync(join(tmpdir(), 'torq-build-android-')))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string
const playAccount = JSON.stringify({
  type: 'service_account',
  client_email: 'torq@example.iam.gserviceaccount.com',
  private_key: rsaPem,
  private_key_id: 'abcdef0123456789abcdef0123456789abcdef01',
})

/** The fixture release bundle (versionName 2.4.0, versionCode 45) as a React Native build of `APP_ID`. */
async function aabBytes(): Promise<Uint8Array> {
  const manifest = Buffer.from(readFileSync(join(import.meta.dir, 'fixtures/artifacts/manifests/release.pb')))
  // The manifest is protobuf, where a string carries its length: a replacement of the same length keeps it valid.
  Buffer.from(APP_ID).copy(manifest, manifest.lastIndexOf(Buffer.from('dev.example.app')))
  if (nitroBundle !== null)
    return zipOf([
      { name: 'base/manifest/AndroidManifest.xml', data: new Uint8Array(manifest) },
      { name: 'base/assets/main.js', data: nitroBundle },
    ])
  return zipOf([
    { name: 'base/manifest/AndroidManifest.xml', data: new Uint8Array(manifest) },
    { name: 'base/assets/torq-binary.json', data: await rnResource('android') },
    { name: 'base/assets/index.android.bundle', data: rnHermes() },
  ])
}

let server: ReturnType<typeof Bun.serve>
let numberRequests: { floor: number }[] = []
/** The fixture bundle's versionCode: what a Gradle that honours the injected code would have made. */
const BUNDLE_CODE = 45
let numberAnswer: (floor: number) => number = () => BUNDLE_CODE
let registered: RegisterBinaryRequest[] = []
let uploads: Record<string, unknown>[] = []
let requests: string[] = []

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      requests.push(body)
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: 22 })
      if (url.pathname === '/v1/dash/build-numbers') {
        const { floor } = JSON.parse(body) as { floor: number }
        numberRequests.push({ floor })
        return Response.json({ buildNumber: numberAnswer(floor) })
      }
      if (url.pathname === '/v1/dash/binaries' && request.method === 'POST') {
        registered.push(JSON.parse(body) as RegisterBinaryRequest)
        return Response.json({ binary: {}, minSeq: 7, alreadyRegistered: false, sameVersion: [] }, { status: 201 })
      }
      if (url.pathname === '/v1/dash/binaries')
        return Response.json({
          binaries: registered.map((row): DashBinary => ({
            ...row,
            firstSeen: null,
            getsNow: null,
            source: 'registered',
            registeredAt: '2026-12-19T09:00:00.000Z',
          })),
        })
      if (url.pathname === '/v1/dash/store-uploads' && request.method === 'POST') {
        uploads.push({ ...(JSON.parse(body) as object), id: 'up-1' })
        return Response.json({ id: 'up-1' }, { status: 201 })
      }
      if (url.pathname.startsWith('/v1/dash/store-uploads/') && request.method === 'PATCH') {
        Object.assign(uploads[0] as object, JSON.parse(body))
        return Response.json(uploads[0])
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    },
  })
})
afterAll(() => server.stop(true))

interface Call {
  argv: string[]
  cwd: string
  env: Record<string, string>
  /** For Gradle: whether the keystore it was given existed at that moment. */
  keystoreExisted?: boolean
  /** For Gradle: the init script it was given, read at that moment. */
  initScript?: string
}
let gradleCalls: Call[] = []
let stepCalls: Call[] = []
let toolCalls: string[][] = []
/** What `keytool -printcert` prints, and the JDK's `java -version`. */
let signerText: () => string
let javaVersion: string
let gradleExit = 0
/** Set for a NitroUI build: the Hermes bytecode Gradle's bundle holds in `assets/main.js`. */
let nitroBundle: Uint8Array | null = null

const printcert = (owner: string, sha256 = SIGNER_COLONS) =>
  `Signer #1:\n\nSignature:\n\nOwner: ${owner}\nIssuer: ${owner}\nCertificate fingerprints:\n\t SHA1: 00\n\t SHA256: ${sha256}\n`

const nitroDeps: BuildDeps = {
  resolve: async () => {
    throw new Error('NitroUI was looked for in a React Native app')
  },
  split: async () => ({ app: '', fonts: [] }),
  compile: async () => ({ bytecode: new Uint8Array() as Uint8Array<ArrayBuffer> }),
}

function rnProof() {
  const fake = fakeRnDeps({ fingerprint: async () => ({ frameworkId: RN_ID, engine: ENGINE, sources: SOURCES }) })
  const record = fake.deps.compile
  fake.deps.compile = async (hermesc, code, options) => ({
    ...(await record(hermesc, code, options)),
    bytecode: rnHermes() as Uint8Array<ArrayBuffer>,
  })
  return fake.deps
}

const ship: ShipBuildDeps = {
  run: async (argv, options) => {
    const call: Call = { argv, cwd: options.cwd, env: options.env }
    if (argv[0] !== './gradlew') {
      stepCalls.push(call)
      return 0
    }
    const file = /^-PtorqUploadStoreFile=(.*)$/.exec(
      argv.find((a) => a.startsWith('-PtorqUploadStoreFile=')) ?? '',
    )?.[1]
    call.keystoreExisted = file !== undefined && existsSync(file)
    const script = argv[argv.indexOf('--init-script') + 1]
    if (argv.includes('--init-script') && script !== undefined && existsSync(script))
      call.initScript = readFileSync(script, 'utf8')
    gradleCalls.push(call)
    options.onLine('> Task :app:bundleRelease')
    // As a careless build script might: Gradle echoes the password it was given.
    options.onLine(`signing with ${options.env.ORG_GRADLE_PROJECT_torqUploadStorePassword}`)
    if (gradleExit !== 0) return gradleExit
    const dir = join(options.cwd, 'app/build/outputs/bundle/release')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'app-release.aab'), await aabBytes())
    return 0
  },
  tool: async (argv): Promise<RunResult> => {
    toolCalls.push(argv)
    if (argv[1] === '-version') return { code: 0, stdout: '', stderr: javaVersion }
    if (argv[0] === 'keytool' && argv[1] === '-printcert') return { code: 0, stdout: signerText(), stderr: '' }
    throw new Error(`unexpected tool ${argv.join(' ')}`)
  },
  setupWarnings: async () => [],
}

const deps = (overrides: Partial<ShipBuildDeps> = {}): CliDeps => ({
  ...realCliDeps,
  build: nitroDeps,
  rnBuild: rnProof(),
  sleep: async () => {},
  numbers: { expoConfig: async () => null, xcodeSettings: async () => null },
  ship: { ...ship, ...overrides },
})

beforeEach(() => {
  numberRequests = []
  numberAnswer = () => BUNDLE_CODE
  registered = []
  uploads = []
  requests = []
  gradleCalls = []
  stepCalls = []
  toolCalls = []
  signerText = () => printcert('CN=Torq Test')
  javaVersion = 'openjdk version "17.0.9" 2023-10-17'
  gradleExit = 0
})

interface Project {
  root: string
  tmp: string
  sdk: string
  env: Record<string, string | undefined>
}

let counter = 0
/** A bare React Native app, initialised, with an upload keystore stored. `options` leave something out. */
async function project(
  options: {
    init?: boolean
    gradlew?: boolean
    keystore?: boolean
    play?: boolean
    packageJson?: Record<string, unknown>
  } = {},
): Promise<Project> {
  const base = join(work, String(counter++))
  const tmp = join(base, 'tmp')
  const sdk = join(base, 'sdk')
  mkdirSync(tmp, { recursive: true })
  mkdirSync(sdk, { recursive: true })
  const root = await makeRnApp(
    options.init === false ? null : { appId: APP_ID, console: `http://localhost:${server.port}` },
    {
      packageJson: options.packageJson,
    },
  )
  await installTorqPackage(root)
  mkdirSync(join(root, '.torq'), { recursive: true })
  writeFileSync(join(root, '.torq/admin-token'), `${ADMIN}\n`)
  mkdirSync(join(root, 'android/app'), { recursive: true })
  if (options.gradlew !== false) writeFileSync(join(root, 'android/gradlew'), '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(
    join(root, 'android/app/build.gradle'),
    'android { defaultConfig { applicationId "dev.example.app" } }\n',
  )
  if (options.keystore !== false)
    await writeStore(root, 'android', {
      'upload.jks': Buffer.from('fake keystore bytes'),
      'upload.json': JSON.stringify({
        alias: 'upload',
        storePassword: STORE_PASSWORD,
        keyPassword: KEY_PASSWORD,
        sha256: SIGNER,
        expires: '2040-01-01T00:00:00.000Z',
      }),
      ...(options.play ? { 'play.json': playAccount } : {}),
    })
  return {
    root,
    tmp,
    sdk,
    env: {
      TORQ_SECRET_TOKEN: TORQ_SECRET,
      PATH: '/usr/bin',
      HOME: tmp,
      TMPDIR: tmp,
      ANDROID_HOME: sdk,
    },
  }
}

interface Run {
  code: number
  out: string[]
  err: string[]
  printed: string
  sent: string
}

async function torq(
  p: Project,
  argv: string[],
  options: { play?: ReturnType<typeof fakePlay>; env?: Record<string, string | undefined>; deps?: CliDeps } = {},
): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const mark = requests.length
  const play = options.play ?? fakePlay()
  const ctx: Context = {
    cwd: p.root,
    env: options.env ?? p.env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('http://localhost') ? fetch(input, init) : play.fetch(input, init)) as typeof fetch,
    readStdin: () => Promise.reject(new Error('no stdin')),
    readSecret: () => Promise.reject(new Error('no prompt')),
  }
  const code = await runCli(argv, ctx, options.deps ?? deps())
  return { code, out, err, printed: [...out, ...err].join('\n'), sent: requests.slice(mark).join('\n') }
}

function expectNoSecret(...texts: string[]) {
  for (const text of texts) {
    for (const secret of [STORE_PASSWORD, KEY_PASSWORD, TORQ_SECRET, rsaPem.trim(), ACCESS_TOKEN])
      expect(text).not.toContain(secret)
    expect(text).not.toContain('BEGIN PRIVATE KEY')
  }
}

const sessionRecords = (p: Project): string[] => {
  const folder = sessionsDir(p.env)
  return existsSync(folder) ? readdirSync(folder) : []
}
const sessionFolders = (p: Project): string[] => readdirSync(p.tmp).filter((name) => name.startsWith('torq-session-'))

describe('torq build --platform android', () => {
  test('builds, checks, copies and registers the bundle, with exactly the documented Gradle call', async () => {
    const p = await project()
    const run = await torq(p, ['build', '--platform', 'android'])
    expect(run.code, run.printed).toBe(0)
    expect(gradleCalls).toHaveLength(1)
    const [call] = gradleCalls as [Call]
    expect(call.argv).toEqual([
      './gradlew',
      ':app:bundleRelease',
      '--no-daemon',
      '--init-script',
      call.argv[4] as string,
      `-PtorqUploadStoreFile=${join(p.root, '.torq/store/android/upload.jks')}`,
      '-PtorqUploadKeyAlias=upload',
      '-PtorqVersionCode=45',
    ])
    expect(call.cwd).toBe(join(p.root, 'android'))
    expect(call.keystoreExisted).toBe(true)
    // The init script sits in the session's folder (removed below). From those properties, it gives the release build
    // type a signing config and sets the release variant's versionCode. It holds no password.
    expect(call.argv[4]).toStartWith(join(p.tmp, 'torq-session-'))
    expect(call.initScript).toContain("prop('torqUploadStorePassword')")
    expect(call.initScript).toContain("prop('torqUploadKeyPassword')")
    expect(call.initScript).toContain("android.buildTypes.getByName('release').signingConfig = upload")
    expect(call.initScript).toContain("prop('torqVersionCode')")
    expect(call.initScript).toContain("onVariants(components.selector().withBuildType('release')")
    expect(call.initScript).toContain('output.versionCode.set(number)')
    expect(call.initScript).not.toContain(STORE_PASSWORD)
    expect(call.initScript).not.toContain(KEY_PASSWORD)
    // The passwords are in the environment and nowhere in the arguments; no Torq variable is.
    expect(call.env.ORG_GRADLE_PROJECT_torqUploadStorePassword).toBe(STORE_PASSWORD)
    expect(call.env.ORG_GRADLE_PROJECT_torqUploadKeyPassword).toBe(KEY_PASSWORD)
    // Every name Gradle gets is a shell identifier: Ubuntu's /bin/sh, which runs gradlew, drops any other.
    for (const name of Object.keys(call.env)) expect(name).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/)
    expect(call.argv.join(' ')).not.toContain(STORE_PASSWORD)
    expect(call.argv.join(' ')).not.toContain(KEY_PASSWORD)
    expect(Object.keys(call.env).filter((name) => name.startsWith('TORQ_'))).toEqual([])
    expect(Object.values(call.env)).not.toContain(TORQ_SECRET)
    expect(call.env.ANDROID_HOME).toBe(p.sdk)

    // The bare app has no project step. The copy is where `torq submit` and the docs expect it.
    expect(stepCalls).toEqual([])
    const copy = join(p.root, '.torq/builds/android-2.4.0-45.aab')
    expect(existsSync(copy)).toBe(true)
    expect(toolCalls.some((argv) => argv.join(' ').startsWith('keytool -printcert -jarfile'))).toBe(true)
    // The number was asked for once, with the project's own number (none) as the floor.
    expect(numberRequests).toEqual([{ floor: 0 }])
    expect(registered).toEqual([
      {
        appId: APP_ID,
        platform: 'android',
        frameworkId: RN_ID,
        binaryVersion: '2.4.0/45',
        framework: 'react-native',
        engine: ENGINE,
        bytecodeVersion: 96,
        bundleSha256: registered[0]?.bundleSha256 as string,
        signedAnswers: true,
        channel: 'production',
        commit: null,
      },
    ])
    expect(run.out.join('\n')).toContain('registered on the server')
    // Gradle's output reached standard error, with the password it echoed masked.
    expect(run.err.join('\n')).toContain('> Task :app:bundleRelease')
    expect(run.err.join('\n')).toContain('signing with ***')
    expectNoSecret(run.printed, run.sent)
    expect(sessionRecords(p)).toEqual([])
    expect(sessionFolders(p)).toEqual([])
  })

  describe('a NitroUI app', () => {
    const nitro07 = { cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.7.0' }

    /** A NitroUI checkout: torq.json names the framework, and app.json is the one given. */
    async function nitroProject(appJson: object) {
      const p = await project()
      const file = join(p.root, 'torq.json')
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), framework: 'nitro-ui' }))
      writeFileSync(join(p.root, 'app.json'), JSON.stringify(appJson))
      return p
    }

    afterEach(() => {
      nitroBundle = null
    })

    test('an app with ota.enabled is refused before any native step or number', async () => {
      const p = await nitroProject({ name: 'App', ota: { enabled: true } })
      const nitroRun = { ...deps(), build: { ...nitroDeps, resolve: async () => nitro07 } }
      const run = await torq(p, ['build', '--platform', 'android'], { deps: nitroRun })
      expect(run.code).toBe(1)
      expect(run.err.join('\n')).toContain('ota.enabled')
      expect(stepCalls).toEqual([])
      expect(toolCalls).toEqual([])
      expect(numberRequests).toEqual([])
      expect(gradleCalls).toEqual([])
      expect(registered).toEqual([])
    })

    const envDirs: string[] = []
    afterEach(() => {
      for (const dir of envDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })
    function envFileOnDisk(): string {
      const dir = mkdtempSync(join(tmpdir(), 'torq-envfile-'))
      envDirs.push(dir)
      writeFileSync(join(dir, '.env.staging'), 'API=staging\n')
      return join(dir, '.env.staging')
    }

    /** A NitroUI 0.7 build with a fake `nitro-ui prepare`; `record` is what it writes into packages.json. */
    async function envFileBuild(env: Record<string, string>, record: boolean) {
      const p = await nitroProject({ name: 'App' })
      mkdirSync(join(p.root, 'node_modules/.bin'), { recursive: true })
      writeFileSync(join(p.root, 'node_modules/.bin/nitro-ui'), '#!/bin/sh\n', { mode: 0o755 })
      const bytecode = await hermesBundle()
      nitroBundle = bytecode
      const requests: SplitRequest[] = []
      const nitroRun = {
        ...deps({
          run: async (argv, options) => {
            const at = argv.indexOf('--env-file')
            if (argv[1] === 'prepare' && record) {
              mkdirSync(join(p.root, '.nitro/android'), { recursive: true })
              writeFileSync(
                join(p.root, '.nitro/android/packages.json'),
                JSON.stringify({ envFile: at === -1 ? null : argv[at + 1] }),
              )
            }
            return ship.run(argv, options)
          },
        }),
        build: {
          ...nitroDeps,
          resolve: async () => nitro07,
          split: async (request: SplitRequest) => {
            requests.push(request)
            return { app: sampleAppCode(), fonts: [] }
          },
          compile: async () => ({ bytecode: new Uint8Array(bytecode) as Uint8Array<ArrayBuffer> }),
        },
      }
      return {
        p,
        requests,
        run: await torq(p, ['build', '--platform', 'android'], { deps: nitroRun, env: { ...p.env, ...env } }),
      }
    }

    test('a NITRO_ENV_FILE that does not exist stops the build before any step', async () => {
      const { requests, run } = await envFileBuild({ NITRO_ENV_FILE: '.env.missing' }, true)
      expect(run.code, run.printed).toBe(1)
      expect(run.err.join('\n')).toContain('does not exist')
      expect(stepCalls).toEqual([])
      expect(requests).toEqual([])
    })

    test('with the env file present, prepare gets --env-file and the proof reads the recorded file', async () => {
      const file = envFileOnDisk()
      const { requests, run } = await envFileBuild({ NITRO_ENV_FILE: file }, true)
      expect(run.code, run.printed).toBe(0)
      const prepare = stepCalls.find((c) => c.argv[1] === 'prepare')
      expect(prepare?.argv.slice(1)).toEqual(['prepare', '--env-file', file])
      expect(requests).toHaveLength(1)
      expect(requests[0]?.envFile).toBe(file)
      expect(registered[0]).toMatchObject({ framework: 'nitro-ui', engine: 'nitro-ui@0.7.0' })
    })

    test('without NITRO_ENV_FILE, prepare gets no flag and the proof uses the .env files', async () => {
      const { requests, run } = await envFileBuild({}, true)
      expect(run.code, run.printed).toBe(0)
      expect(stepCalls.find((c) => c.argv[1] === 'prepare')?.argv.slice(1)).toEqual(['prepare'])
      expect(requests[0]?.envFile).toBeUndefined()
    })

    test('a prepare that did not record the file stops the build before Gradle', async () => {
      const file = envFileOnDisk()
      const { run } = await envFileBuild({ NITRO_ENV_FILE: file }, false)
      expect(run.code).toBe(1)
      expect(run.err.join('\n')).toContain('did not record NITRO_ENV_FILE')
      expect(gradleCalls).toEqual([])
      expect(registered).toEqual([])
    })
  })

  test('--json prints one object with the documented fields and no secret', async () => {
    const p = await project()
    const run = await torq(p, ['build', '--platform', 'android', '--json'])
    expect(run.code, run.printed).toBe(0)
    expect(run.out).toHaveLength(1)
    const report = JSON.parse(run.out[0] as string) as Record<string, unknown>
    const artifact = join(p.root, '.torq/builds/android-2.4.0-45.aab')
    expect(Object.keys(report).sort()).toEqual(
      [
        'artifact',
        'buildNumber',
        'frameworkId',
        'platform',
        'registered',
        'sha256',
        'size',
        'upload',
        'version',
      ].sort(),
    )
    expect(report).toMatchObject({
      platform: 'android',
      artifact,
      version: '2.4.0',
      buildNumber: 45,
      frameworkId: RN_ID,
      registered: true,
      upload: null,
      size: readFileSync(artifact).byteLength,
    })
    expect(report.sha256).toBe(new Bun.CryptoHasher('sha256').update(readFileSync(artifact)).digest('hex'))
    expectNoSecret(run.printed, run.sent)
  })

  test('a keystore from TORQ_STORE_ANDROID is written into the session folder for Gradle, and removed after', async () => {
    const p = await project({ keystore: false })
    const files = new Map<string, Buffer>([
      ['upload.jks', Buffer.from('fake keystore bytes')],
      [
        'upload.json',
        Buffer.from(
          JSON.stringify({ alias: 'upload', storePassword: STORE_PASSWORD, keyPassword: KEY_PASSWORD, sha256: SIGNER }),
        ),
      ],
    ])
    const variable = packStore({ platform: 'android', source: 'variable', files, dir: null })
    const run = await torq(p, ['build', '--platform', 'android'], { env: { ...p.env, TORQ_STORE_ANDROID: variable } })
    expect(run.code, run.printed).toBe(0)
    const file = (gradleCalls[0] as Call).argv.find((arg) => arg.startsWith('-PtorqUploadStoreFile=')) as string
    expect(file).toContain(join(p.tmp, 'torq-session-'))
    expect((gradleCalls[0] as Call).keystoreExisted).toBe(true)
    expect(Object.keys((gradleCalls[0] as Call).env)).not.toContain('TORQ_STORE_ANDROID')
    expectNoSecret(run.printed, run.sent)
    expect(run.printed).not.toContain(variable)
    expect(sessionFolders(p)).toEqual([])
    expect(sessionRecords(p)).toEqual([])
  })

  test('a failed Gradle run exits 1 and still removes the session folder', async () => {
    const p = await project()
    gradleExit = 3
    const run = await torq(p, ['build', '--platform', 'android'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('Gradle failed (exit 3)')
    expect(registered).toEqual([])
    expectNoSecret(run.printed, run.sent)
    expect(sessionFolders(p)).toEqual([])
    expect(sessionRecords(p)).toEqual([])
  })

  test.each([
    ['no torq init', () => project({ init: false }), 'torq.json not found. Run `torq init`'],
    [
      'another update system',
      () => project({ packageJson: { dependencies: { 'react-native': '0.89.0', 'expo-updates': '1.0.0' } } }),
      'this project uses expo-updates',
    ],
    ['no android/gradlew', () => project({ gradlew: false }), 'android/gradlew was not found'],
    ['no upload keystore', () => project({ keystore: false }), 'no upload keystore is stored'],
  ])('%s: refused before a number is taken', async (_label, make, message) => {
    const p = await make()
    const run = await torq(p, ['build', '--platform', 'android'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain(message)
    expect(numberRequests).toEqual([])
    expect(gradleCalls).toEqual([])
    expect(registered).toEqual([])
    expect(sessionFolders(p)).toEqual([])
    expect(sessionRecords(p)).toEqual([])
  })

  test('no JDK, an old JDK and no Android SDK are refused before a number is taken', async () => {
    const p = await project()
    javaVersion = 'openjdk version "11.0.21" 2023-10-17'
    const old = await torq(p, ['build', '--platform', 'android'])
    expect(old.err.join('\n')).toContain('need JDK 17 or later')
    javaVersion = 'java version "1.8.0_392"'
    expect((await torq(p, ['build', '--platform', 'android'])).err.join('\n')).toContain('need JDK 17 or later')

    const none = await torq(p, ['build', '--platform', 'android'], {
      deps: deps({
        tool: async () => {
          throw new Error('java was not found')
        },
      }),
    })
    expect(none.err.join('\n')).toContain('Java was not found')

    javaVersion = 'openjdk version "21.0.1" 2023-10-17'
    const noSdk = await torq(p, ['build', '--platform', 'android'], { env: { ...p.env, ANDROID_HOME: undefined } })
    expect(noSdk.err.join('\n')).toContain('Set ANDROID_HOME')
    for (const run of [old, none, noSdk]) expect(run.code).toBe(1)
    expect(numberRequests).toEqual([])
    expect(gradleCalls).toEqual([])
  })

  test('an app whose JavaScript never takes an update is refused before any native step or number', async () => {
    const p = await project()
    const withCode = (bundleCode: string) => ({ ...deps(), rnBuild: fakeRnDeps({ bundleCode }).deps })
    const noClient = await torq(p, ['build', '--platform', 'android'], {
      deps: withCode(RENDERS_PROVIDER_CODE),
    })
    expect(noClient.err.join('\n')).toContain('The bundle has no __torqClient')
    // Liken's first store builds: the package imported, its provider never rendered.
    const noProvider = await torq(p, ['build', '--platform', 'android'], {
      deps: withCode('globalThis.__torqClient = {}\n'),
    })
    expect(noProvider.err.join('\n')).toContain('The app never renders <TorqProvider>')
    for (const run of [noClient, noProvider]) {
      expect(run.code).toBe(1)
      expect(run.out.join('\n')).toContain("Checking the app's JavaScript for android")
    }
    expect(stepCalls).toEqual([])
    expect(toolCalls).toEqual([])
    expect(numberRequests).toEqual([])
    expect(gradleCalls).toEqual([])
    expect(registered).toEqual([])
  })

  test('--submit checks Play before taking a number: no key, no app, no permission', async () => {
    const noKey = await project()
    const missing = await torq(noKey, ['build', '--platform', 'android', '--submit'])
    expect(missing.code).toBe(1)
    expect(missing.err.join('\n')).toContain('torq credentials import-play-key')

    const p = await project({ play: true })
    const play = fakePlay()
    play.answer('POST edits', { status: 404, fixture: 'error-404' })
    const absent = await torq(p, ['build', '--platform', 'android', '--submit'], { play })
    expect(absent.code).toBe(1)
    expect(absent.err.join('\n')).toContain('Play has no app dev.example.app')

    const forbidden = fakePlay()
    forbidden.answer('POST edits', { status: 403, fixture: 'error-403' })
    const denied = await torq(p, ['build', '--platform', 'android', '--submit'], { play: forbidden })
    expect(denied.code).toBe(1)
    expect(denied.err.join('\n')).toContain('Release to testing tracks')

    expect(numberRequests).toEqual([])
    expect(gradleCalls).toEqual([])
    expect(registered).toEqual([])
    expectNoSecret(missing.printed, absent.printed, denied.printed, absent.sent, denied.sent)
  })

  test('a bundle whose versionCode is not the number taken is refused, and is not registered or kept', async () => {
    const p = await project()
    numberAnswer = () => BUNDLE_CODE + 1
    const run = await torq(p, ['build', '--platform', 'android'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('the bundle has versionCode 45, not 46')
    expect(run.err.join('\n')).toContain('did not use the injected version code')
    expect(registered).toEqual([])
    expect(existsSync(join(p.root, '.torq/builds'))).toBe(false)
    expect(sessionFolders(p)).toEqual([])
  })

  test('a debug-signed bundle, or one signed with another key, is refused and not registered', async () => {
    const p = await project()
    signerText = () => printcert('CN=Android Debug, O=Android, C=US')
    const debug = await torq(p, ['build', '--platform', 'android'])
    expect(debug.code).toBe(1)
    expect(debug.err.join('\n')).toContain('signed with the Android debug key')

    signerText = () => printcert('CN=Someone Else', 'CD:'.repeat(31) + 'CD')
    const other = await torq(p, ['build', '--platform', 'android'])
    expect(other.code).toBe(1)
    expect(other.err.join('\n')).toContain('signed with a key other than the stored upload key')

    signerText = () => 'jar is unsigned.\n'
    expect((await torq(p, ['build', '--platform', 'android'])).err.join('\n')).toContain('found no signature')
    expect(registered).toEqual([])
    expect(existsSync(join(p.root, '.torq/builds'))).toBe(false)
  })

  test('--submit uploads the registered file and --json joins the upload report to the build report', async () => {
    const p = await project({ play: true })
    const play = fakePlay()
    const run = await torq(p, ['build', '--platform', 'android', '--submit', '--json'], { play })
    expect(run.code, run.printed).toBe(0)
    // Play's highest versionCode (44) is the floor; the check came before the number.
    expect(numberRequests).toEqual([{ floor: 44 }])
    expect(play.count('POST upload edits/:id/bundles')).toBe(1)
    expect(uploads[0]).toMatchObject({
      platform: 'android',
      buildNumber: 45,
      store: 'play',
      forced: false,
      state: 'ready',
    })
    expect(run.out).toHaveLength(1)
    const report = JSON.parse(run.out[0] as string) as { buildNumber: number; upload: Record<string, unknown> }
    expect(report.buildNumber).toBe(45)
    expect(report.upload).toMatchObject({ result: 'uploaded', versionCode: 45, track: 'internal', released: true })
    expectNoSecret(run.printed, run.sent)
  })

  test('a platform is required, and --scheme is for iOS', async () => {
    const p = await project()
    expect((await torq(p, ['build'])).err.join('\n')).toContain('--platform ios or --platform android is required')
    expect((await torq(p, ['build', '--platform', 'android', '--scheme', 'App'])).err.join('\n')).toContain(
      '--scheme is for iOS builds',
    )
    expect(numberRequests).toEqual([])
  })
})

describe('the native project step', () => {
  async function app(files: Record<string, string>, packageJson: object = {}): Promise<string> {
    const root = realpathSync(mkdtempSync(join(work, 'proj-')))
    writeFileSync(join(root, 'package.json'), JSON.stringify(packageJson))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }

  test('Expo: prebuild --clean --no-install through the project’s own Expo CLI, with childEnv', async () => {
    const root = await app(
      {
        'node_modules/expo/package.json': '{"name":"expo","version":"59.0.0"}',
        'node_modules/@expo/cli/package.json': '{"name":"@expo/cli","main":"index.js"}',
        'node_modules/@expo/cli/index.js': '',
      },
      { dependencies: { expo: '~59.0.0', 'react-native': '0.89.0' } },
    )
    const [step] = projectSteps(root, 'react-native', true, 'android', {})
    expect(step?.argv.slice(1)).toEqual([
      join(root, 'node_modules/@expo/cli/index.js'),
      'prebuild',
      '--clean',
      '--no-install',
      '--platform',
      'android',
    ])
    const lines: string[] = []
    const seen: { argv: string[]; cwd: string; env: Record<string, string> }[] = []
    await prepareProject({
      root,
      framework: 'react-native',
      expo: true,
      platform: 'android',
      env: { PATH: '/usr/bin', TORQ_SECRET_TOKEN: TORQ_SECRET },
      run: async (argv, options) => {
        seen.push({ argv, cwd: options.cwd, env: options.env })
        options.onLine('prebuild output')
        return 0
      },
      log: (line) => lines.push(line),
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.cwd).toBe(root)
    expect(Object.keys(seen[0]?.env ?? {}).filter((name) => name.startsWith('TORQ_'))).toEqual([])
    expect(lines).toContain('prebuild output')
  })

  test('NitroUI: nitro-ui prepare. A bare React Native app has no step. A failing step stops the build', async () => {
    const root = await app({ 'node_modules/.bin/nitro-ui': '#!/bin/sh\n' })
    expect(projectSteps(root, 'nitro-ui', false, 'android', {})[0]?.argv).toEqual([
      join(root, 'node_modules/.bin/nitro-ui'),
      'prepare',
    ])
    expect(projectSteps(root, 'nitro-ui', false, 'android', {}, '/e/.env.staging')[0]?.argv.slice(1)).toEqual([
      'prepare',
      '--env-file',
      '/e/.env.staging',
    ])
    expect(projectSteps(root, 'react-native', false, 'android', {})).toEqual([])
    const failing = prepareProject({
      root,
      framework: 'nitro-ui',
      expo: false,
      platform: 'android',
      env: {},
      run: async () => 2,
      log: () => {},
    })
    await expect(failing).rejects.toThrow('nitro-ui prepare failed (exit 2)')
  })
})

describe('setup checks for one platform', () => {
  test('an Android build does not need the iOS edit, and an iOS build does not need the Android one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'torq-setup-'))
    try {
      mkdirSync(join(root, 'ios/App'), { recursive: true })
      writeFileSync(join(root, 'ios/App/AppDelegate.swift'), 'class AppDelegate {}\n')
      mkdirSync(join(root, 'android/app/src/main/java/app'), { recursive: true })
      writeFileSync(join(root, 'android/app/src/main/java/app/MainApplication.kt'), 'Torq.jsBundleFile(context)\n')
      expect(await setupWarnings(root, false, 'android')).toEqual([])
      expect((await setupWarnings(root, false, 'ios')).join('\n')).toContain('Torq.bundleURL()')
      expect(await setupWarnings(root, false)).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
