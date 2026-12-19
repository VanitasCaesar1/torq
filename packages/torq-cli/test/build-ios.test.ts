import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync, X509Certificate } from 'node:crypto'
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
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import type { ShipBuildDeps } from '../src/commands/build'
import type { Context } from '../src/context'
import { mainTarget, readTargets } from '../src/ship/build-ios'
import type { Runner, RunResult } from '../src/ship/certs'
import { setReleaseSettings } from '../src/ship/pbxproj'
import {
  closeSession,
  openSession,
  recordFile,
  recordKeychain,
  recordProfile,
  recoverSessions,
  sessionsDir,
} from '../src/ship/session'
import { packStore, writeStore } from '../src/ship/store'
import { MIN_XCODE, xcodeMajor } from '../src/ship/xcode'
import { BUNDLE_ID, fakeApple } from './apple-fake'
import { rnResource, rnHermes, zipOf } from './fixtures/artifacts/make-fixtures'
import { writeRnIpa } from './fixtures/artifacts/make-fixtures'
import { fakeRnDeps, installTorqPackage, makeRnApp, RN_ID } from './rn-helpers'

const APP_ID = 'dev-example-app'
const EXT_ID = `${BUNDLE_ID}.share`
const ADMIN = 'admin-token-value-1234567890'
const P12_PASSWORD = 'p12-pass-6d2f90a1'
const TORQ_SECRET = 'torq-env-secret-5521aa'
const TEAM = 'ABCDE12345'
/** A self-signed "Apple Distribution" certificate, made once with openssl. */
const CERT_DER = Buffer.from(
  'MIIDNjCCAh4CCQDcpp7KspxNtDANBgkqhkiG9w0BAQsFADBcMTIwMAYDVQQDDClBcHBsZSBEaXN0cmlidXRpb246IFRlc3QgTHRkIChBQkNERTEyMzQ1KTETMBEGA1UECwwKQUJDREUxMjM0NTERMA8GA1UECgwIVGVzdCBMdGQwIBcNMjYxMjE4MjAyMjE2WhgPMjEyNjExMjQyMDIyMTZaMFwxMjAwBgNVBAMMKUFwcGxlIERpc3RyaWJ1dGlvbjogVGVzdCBMdGQgKEFCQ0RFMTIzNDUpMRMwEQYDVQQLDApBQkNERTEyMzQ1MREwDwYDVQQKDAhUZXN0IEx0ZDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALxqpLmmhAKW+ilx2MhEXWWsuoXy148vMxKVBj6eRVqTzGFGbfqoh6pGegRdwgUxZusDmLP9acJtU0JQ/yNFzhUlIKLOedW0ARug12SdFmlOI4OkQOlYFU1trHpU14NvHcA1q4JVS/vrjhAbLc5jugGJ2Ol4a6oFLyhXytSsiTOsl3jboNPTz7m2gBZJPaG2vHV5ejKKzoa/oQJFIMuGYRwFlIQS/sQ1FyFklYT9293DqD+oU1SM3T9SDvL2ZXTzdky1HGKHYAeMKnteLWZur1021l2vF9TITVH53vBrNfTBd0UM/xhPBz47PveiZr2ngNBKSc8QBTNw3lxoKAM8eXkCAwEAATANBgkqhkiG9w0BAQsFAAOCAQEAOT/fhdlaOdff2ic78z2gcIRYX/sZCGPyrjt1aT0F22MuNWFW9xUwxWLhxygAxNfM33nhPiUYjomUQTpLdIUHKv9uZa4zH1dQfJHtbcF7X7tFlqnfWfKD4BnG3uQfFhBT35TG59f9pYSD8uYiM01wILGrESOBCivHugLV7QA8q59K5at5VD4fA7VqD2SYcEptQZ6TB5wdU91+WCnJ3JNeqnG1cfQtY8OFp8kecogD2rwaJpAjcu42/wddXmeh3+qzaQuQb5VUlfi0L3NjVPpgzCZOqXwd150Ho3nkDxz9u1FTeNwbuiAe2MJS8UqqMiMNfuInsu+/B8w79wRlM7+BxA==',
  'base64',
)
const CERT_SHA1 = new X509Certificate(CERT_DER).fingerprint.replaceAll(':', '')
const OTHER_KEYCHAIN = '/Users/someone/Library/Keychains/login.keychain-db'
const SOURCES: Source[] = [
  { type: 'dir', id: 'ios', hash: '1'.repeat(64) },
  { type: 'package', id: 'node_modules/react-native/package.json', hash: '2'.repeat(64) },
]

const work = realpathSync(mkdtempSync(join(tmpdir(), 'torq-build-ios-')))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const ecPem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string
const ascKey = { keyId: 'ABCDE12345', issuerId: '11111111-2222-3333-4444-555555555555', privateKey: ecPem }

// The project ---------------------------------------------------------------------------------------------------------

const TARGET_IDS = { Example: ['01', '02', '03', '04'], ShareExt: ['11', '12', '13', '14'] } as const
const id = (suffix: string): string => `A1B2C3D4E5F6071829${suffix.padStart(6, '0')}`

/** Debug is `NO`: it must never change. */
const DEBUG_SETTINGS = (name: string) => `\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${name};\n\t\t\t\tSDKROOT = iphoneos;\n`
const RELEASE_SETTINGS = (name: string) =>
  `\t\t\t\tCODE_SIGN_IDENTITY = "iPhone Developer";\n\t\t\t\t"CODE_SIGN_IDENTITY[sdk=iphoneos*]" = "iPhone Developer";\n\t\t\t\tCURRENT_PROJECT_VERSION = 1;\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${name};\n`

function pbxproj(): string {
  const targets: [keyof typeof TARGET_IDS, string, string][] = [
    ['Example', BUNDLE_ID, 'com.apple.product-type.application'],
    ['ShareExt', EXT_ID, 'com.apple.product-type.app-extension'],
  ]
  let text = '// !$*UTF8*$!\n{\n\tarchiveVersion = 1;\n\tclasses = {\n\t};\n\tobjectVersion = 54;\n\tobjects = {\n\n'
  text += '/* Begin PBXNativeTarget section */\n'
  for (const [name, , type] of targets) {
    const [target, , , list] = TARGET_IDS[name]
    text += `\t\t${id(target)} /* ${name} */ = {\n\t\t\tisa = PBXNativeTarget;\n\t\t\tbuildConfigurationList = ${id(list)} /* Build configuration list for PBXNativeTarget "${name}" */;\n\t\t\tbuildPhases = (\n\t\t\t);\n\t\t\tname = ${name};\n\t\t\tproductName = ${name};\n\t\t\tproductType = "${type}";\n\t\t};\n`
  }
  text += '/* End PBXNativeTarget section */\n\n/* Begin XCBuildConfiguration section */\n'
  for (const [name, bundle] of targets) {
    const [, debug, release] = TARGET_IDS[name]
    text += `\t\t${id(debug)} /* Debug */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n${DEBUG_SETTINGS(bundle)}\t\t\t};\n\t\t\tname = Debug;\n\t\t};\n`
    text += `\t\t${id(release)} /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n${RELEASE_SETTINGS(bundle)}\t\t\t};\n\t\t\tname = Release;\n\t\t};\n`
  }
  text += '/* End XCBuildConfiguration section */\n\n/* Begin XCConfigurationList section */\n'
  for (const [name] of targets) {
    const [, debug, release, list] = TARGET_IDS[name]
    text += `\t\t${id(list)} /* Build configuration list for PBXNativeTarget "${name}" */ = {\n\t\t\tisa = XCConfigurationList;\n\t\t\tbuildConfigurations = (\n\t\t\t\t${id(debug)} /* Debug */,\n\t\t\t\t${id(release)} /* Release */,\n\t\t\t);\n\t\t\tdefaultConfigurationName = Release;\n\t\t};\n`
  }
  return `${text}/* End XCConfigurationList section */\n\t};\n\trootObject = ${id('99')} /* Project object */;\n}\n`
}

const infoPlist = (options: {
  id: string
  build: string
  encryption?: boolean
}) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>${options.id}</string>
\t<key>CFBundleShortVersionString</key>
\t<string>2.4.0</string>
\t<key>CFBundleVersion</key>
\t<string>${options.build}</string>
${options.encryption === undefined ? '' : `\t<key>ITSAppUsesNonExemptEncryption</key>\n\t<${options.encryption}/>\n`}\t<key>Torq</key>
\t<dict>
\t\t<key>Server</key>
\t\t<string>https://torq.example.com</string>
\t\t<key>AppId</key>
\t\t<string>${APP_ID}</string>
\t\t<key>Channel</key>
\t\t<string>production</string>
\t</dict>
</dict>
</plist>
`

/** An `.ipa` of the app and its extension, each with the build number it is given. */
async function ipaBytes(builds: { app: string; ext: string }): Promise<Uint8Array> {
  return zipOf([
    {
      name: 'Payload/Example.app/Info.plist',
      data: infoPlist({ id: BUNDLE_ID, build: builds.app, encryption: false }),
    },
    { name: 'Payload/Example.app/ReactNativeTorq.bundle/torq-binary.json', data: await rnResource('ios') },
    { name: 'Payload/Example.app/main.jsbundle', data: rnHermes() },
    {
      name: 'Payload/Example.app/PlugIns/ShareExt.appex/Info.plist',
      data: infoPlist({ id: EXT_ID, build: builds.ext }),
    },
  ])
}

function profileBytes(bundleId: string, options: { expires?: Date } = {}): Buffer {
  const expires = options.expires ?? new Date(Date.now() + 200 * 86_400_000)
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Name</key><string>Torq ${bundleId}</string>
<key>UUID</key><string>${bundleId === BUNDLE_ID ? '0F0F0F0F-1111-2222-3333-444444444444' : '0F0F0F0F-1111-2222-3333-555555555555'}</string>
<key>TeamIdentifier</key><array><string>${TEAM}</string></array>
<key>ExpirationDate</key><date>${expires.toISOString().replace(/\.\d+Z$/, 'Z')}</date>
<key>DeveloperCertificates</key><array><data>${CERT_DER.toString('base64')}</data></array>
<key>Entitlements</key><dict>
<key>application-identifier</key><string>${TEAM}.${bundleId}</string>
<key>get-task-allow</key><false/>
</dict></dict></plist>`
  return Buffer.concat([Buffer.from([0x30, 0x82, 0x0a, 0x00]), Buffer.from(xml), Buffer.from([0xa0, 0x82, 0x01])])
}

// The fake world ------------------------------------------------------------------------------------------------------

let server: ReturnType<typeof Bun.serve>
let numberRequests: { floor: number }[] = []
let numberAnswer: (floor: number) => number = () => 45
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
}
/** What the project and the machine looked like when `xcodebuild archive` ran. */
interface Snapshot {
  pbxproj: string
  appInfo: string
  extInfo: string
  list: string[]
  keychainExists: boolean
  profiles: string[]
}

let stepCalls: Call[] = []
let archiveCalls: Call[] = []
let exportCalls: Call[] = []
let snapshot: Snapshot | null = null
let exportOptionsText = ''
let toolCalls: string[][] = []
let securityCalls: { argv: string[]; input?: string }[] = []
let searchList: string[] = []
let xcodeVersion = 'Xcode 26.1\nBuild version 17B55'
let archiveExit = 0
/** The build numbers of the files in the `.ipa`: undefined means the number the archive was given. */
let ipaBuilds: { app?: string; ext?: string } = {}
let currentProject: Project

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })

const buildSettings = (root: string) =>
  JSON.stringify([
    ...(
      [
        ['Example', BUNDLE_ID, 'com.apple.product-type.application', 'Example/Info.plist'],
        ['ShareExt', EXT_ID, 'com.apple.product-type.app-extension', 'ShareExt/Info.plist'],
      ] as const
    ).map(([target, bundle, type, plist]) => ({
      action: 'build',
      target,
      buildSettings: {
        TARGET_NAME: target,
        PRODUCT_BUNDLE_IDENTIFIER: bundle,
        PRODUCT_TYPE: type,
        PROJECT_FILE_PATH: join(root, 'ios/Example.xcodeproj'),
        SRCROOT: join(root, 'ios'),
        INFOPLIST_FILE: plist,
        MARKETING_VERSION: '2.4.0',
      },
    })),
    {
      action: 'build',
      target: 'React-Core',
      buildSettings: {
        TARGET_NAME: 'React-Core',
        PRODUCT_BUNDLE_IDENTIFIER: 'org.cocoapods.React-Core',
        PRODUCT_TYPE: 'com.apple.product-type.framework',
        PROJECT_FILE_PATH: join(root, 'ios/Pods/Pods.xcodeproj'),
      },
    },
  ])

/** A `security` that keeps a search list and makes and removes keychain files, as the real one does. */
const security: Runner = async (argv, _env, input) => {
  securityCalls.push({ argv, input })
  const command = argv[1] === '-i' ? (input ?? '').split(' ')[0] : argv[1]
  const quoted = [...(input ?? '').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(
    (match) => JSON.parse(`"${match[1]}"`) as string,
  )
  if (command === 'create-keychain') writeFileSync(quoted.at(-1) as string, '')
  if (command === 'list-keychains') {
    const at = argv.indexOf('-s')
    if (at < 0) return ok(searchList.map((path) => `    "${path}"`).join('\n') + '\n')
    searchList = argv.slice(at + 1)
  }
  if (command === 'delete-keychain') {
    rmSync(argv[2] as string, { force: true })
    searchList = searchList.filter((path) => path !== argv[2])
  }
  return ok()
}

const ship: ShipBuildDeps = {
  run: async (argv, options) => {
    const call: Call = { argv, cwd: options.cwd, env: options.env }
    if (argv[0] !== 'xcodebuild') {
      stepCalls.push(call)
      return 0
    }
    const root = currentProject.root
    if (argv[1] === 'archive') {
      archiveCalls.push(call)
      const keychain =
        /--keychain (.*)$/.exec(argv.find((a) => a.startsWith('OTHER_CODE_SIGN_FLAGS=')) ?? '')?.[1] ?? ''
      const profiles = join(currentProject.tmp, 'Library/MobileDevice/Provisioning Profiles')
      snapshot = {
        pbxproj: readFileSync(join(root, 'ios/Example.xcodeproj/project.pbxproj'), 'utf8'),
        appInfo: readFileSync(join(root, 'ios/Example/Info.plist'), 'utf8'),
        extInfo: readFileSync(join(root, 'ios/ShareExt/Info.plist'), 'utf8'),
        list: [...searchList],
        keychainExists: existsSync(keychain),
        profiles: existsSync(profiles) ? readdirSync(profiles) : [],
      }
      options.onLine('** ARCHIVE started **')
      // As a careless build script might: Xcode echoes a password it was never given, but the line must still be masked.
      options.onLine(`codesign with ${P12_PASSWORD}`)
      return archiveExit
    }
    exportCalls.push(call)
    const exportPath = argv[argv.indexOf('-exportPath') + 1] as string
    exportOptionsText = readFileSync(argv[argv.indexOf('-exportOptionsPlist') + 1] as string, 'utf8')
    const number = /CURRENT_PROJECT_VERSION=(\d+)/.exec(archiveCalls.at(-1)?.argv.join(' ') ?? '')?.[1] ?? '0'
    mkdirSync(exportPath, { recursive: true })
    writeFileSync(
      join(exportPath, 'Example.ipa'),
      await ipaBytes({ app: ipaBuilds.app ?? number, ext: ipaBuilds.ext ?? number }),
    )
    return 0
  },
  tool: async (argv, env, input): Promise<RunResult> => {
    toolCalls.push(argv)
    if (argv[0] === 'security') return security(argv, env, input)
    if (argv[0] === 'xcodebuild' && argv[1] === '-version') return ok(xcodeVersion)
    if (argv[0] === 'xcodebuild' && argv[1] === '-showBuildSettings') return ok(buildSettings(currentProject.root))
    throw new Error(`unexpected tool ${argv.join(' ')}`)
  },
  setupWarnings: async () => [],
}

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
  numberAnswer = () => 45
  registered = []
  uploads = []
  requests = []
  stepCalls = []
  archiveCalls = []
  exportCalls = []
  snapshot = null
  exportOptionsText = ''
  toolCalls = []
  securityCalls = []
  searchList = [OTHER_KEYCHAIN]
  xcodeVersion = 'Xcode 26.1\nBuild version 17B55'
  archiveExit = 0
  ipaBuilds = {}
})

interface Project {
  root: string
  tmp: string
  env: Record<string, string | undefined>
  /** The files Torq changes, as they were. */
  originals: Record<string, string>
}

let counter = 0
/** A bare React Native app, initialised, with an Xcode project of an app and a share extension and its credentials. */
async function project(
  options: { profiles?: string[]; encryption?: boolean; asc?: boolean; certificate?: boolean } = {},
): Promise<Project> {
  const base = join(work, String(counter++))
  const tmp = join(base, 'tmp')
  mkdirSync(tmp, { recursive: true })
  const root = await makeRnApp({ appId: APP_ID, console: `http://localhost:${server.port}` })
  await installTorqPackage(root)
  mkdirSync(join(root, '.torq'), { recursive: true })
  writeFileSync(join(root, '.torq/admin-token'), `${ADMIN}\n`)
  const ios = join(root, 'ios')
  mkdirSync(join(ios, 'Example.xcworkspace'), { recursive: true })
  mkdirSync(join(ios, 'Example.xcodeproj'), { recursive: true })
  mkdirSync(join(ios, 'Example'), { recursive: true })
  mkdirSync(join(ios, 'ShareExt'), { recursive: true })
  const files: Record<string, string> = {
    'ios/Example.xcodeproj/project.pbxproj': pbxproj(),
    'ios/Example/Info.plist': infoPlist({ id: BUNDLE_ID, build: '1', encryption: options.encryption }),
    // The bare template: the number comes from the build setting.
    'ios/ShareExt/Info.plist': infoPlist({ id: EXT_ID, build: '$(CURRENT_PROJECT_VERSION)' }),
  }
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text)
  const bundleIds = options.profiles ?? [BUNDLE_ID, EXT_ID]
  if (options.certificate !== false)
    await writeStore(root, 'ios', {
      'distribution.p12': Buffer.from('fake p12 bytes'),
      'distribution.json': JSON.stringify({
        password: P12_PASSWORD,
        team: TEAM,
        sha1: CERT_SHA1.toLowerCase(),
        expires: '2126-11-24T00:00:00.000Z',
      }),
      ...Object.fromEntries(bundleIds.map((name) => [`profiles/${name}.mobileprovision`, profileBytes(name)])),
      ...(options.asc ? { 'asc-upload.json': JSON.stringify(ascKey) } : {}),
    })
  currentProject = {
    root,
    tmp,
    originals: files,
    env: {
      TORQ_EXPERIMENTAL_SHIP: '1',
      TORQ_SECRET_TOKEN: TORQ_SECRET,
      PATH: '/usr/bin',
      HOME: tmp,
      TMPDIR: tmp,
    },
  }
  return currentProject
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
  options: { apple?: ReturnType<typeof fakeApple>; env?: Record<string, string | undefined> } = {},
): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const mark = requests.length
  const apple = options.apple ?? fakeApple()
  currentProject = p
  const ctx: Context = {
    cwd: p.root,
    env: options.env ?? p.env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('http://localhost') ? fetch(input, init) : apple.fetch(input, init)) as typeof fetch,
    readStdin: () => Promise.reject(new Error('no stdin')),
    readSecret: () => Promise.reject(new Error('no prompt')),
  }
  const code = await runCli(argv, ctx, deps())
  return { code, out, err, printed: [...out, ...err].join('\n'), sent: requests.slice(mark).join('\n') }
}

/** The password `create-keychain` was given, read from the command on standard input. */
const keychainPassword = (): string =>
  JSON.parse(
    /create-keychain "-p" ("(?:[^"\\]|\\.)*")/.exec(
      securityCalls.find((call) => call.input?.startsWith('create-keychain'))?.input ?? '',
    )?.[1] ?? '""',
  ) as string

function expectNoSecret(...texts: string[]) {
  const kc = keychainPassword()
  for (const text of texts) {
    for (const secret of [P12_PASSWORD, TORQ_SECRET, ecPem.trim()]) expect(text).not.toContain(secret)
    if (kc !== '') expect(text).not.toContain(kc)
  }
}

const sessionFolders = (p: Project): string[] => readdirSync(p.tmp).filter((name) => name.startsWith('torq-session-'))
const sessionRecords = (p: Project): string[] => {
  const folder = sessionsDir(p.env)
  return existsSync(folder) ? readdirSync(folder) : []
}
const read = (p: Project, path: string): string => readFileSync(join(p.root, path), 'utf8')
const PBX = 'ios/Example.xcodeproj/project.pbxproj'

function expectRestored(p: Project) {
  for (const [path, text] of Object.entries(p.originals)) expect(read(p, path)).toBe(text)
}

// Tests ---------------------------------------------------------------------------------------------------------------

describe('torq build --platform ios', () => {
  test('builds an app with one extension: settings written, archived in a keychain, exported, checked, registered', async () => {
    const p = await project()
    const run = await torq(p, ['build', '--platform', 'ios', '--json'])
    expect(run.code, run.printed).toBe(0)

    // The pods step runs in ios/ (no Gemfile in this app).
    expect(stepCalls).toHaveLength(1)
    expect(stepCalls[0]?.argv).toEqual(['pod', 'install'])
    expect(stepCalls[0]?.cwd).toBe(join(p.root, 'ios'))

    // The archive: the number from the server, the keychain flag, and nothing secret in argv or environment.
    expect(archiveCalls).toHaveLength(1)
    const [archive] = archiveCalls as [Call]
    const keychain = /--keychain (.*)$/.exec(archive.argv.at(-1) as string)?.[1] as string
    expect(keychain.endsWith('/torq.keychain-db')).toBe(true)
    expect(archive.argv.slice(0, 11)).toEqual([
      'xcodebuild',
      'archive',
      '-workspace',
      join(p.root, 'ios/Example.xcworkspace'),
      '-scheme',
      'Example',
      '-configuration',
      'Release',
      '-destination',
      'generic/platform=iOS',
      '-archivePath',
    ])
    expect(archive.argv.at(-2)).toBe('CURRENT_PROJECT_VERSION=45')
    expect(Object.keys(archive.env)).not.toContain('TORQ_SECRET_TOKEN')
    expect(Object.values(archive.env)).not.toContain(P12_PASSWORD)
    expect(archive.argv.join(' ')).not.toContain(P12_PASSWORD)

    // What Xcode saw: both targets signed by their own profile, the number set, Debug untouched, pods left out.
    const seen = snapshot as unknown as Snapshot
    for (const name of [BUNDLE_ID, EXT_ID])
      expect(seen.pbxproj).toContain(`PROVISIONING_PROFILE_SPECIFIER = "Torq ${name}";`)
    expect(seen.pbxproj.match(/DEVELOPMENT_TEAM = ABCDE12345;/g)).toHaveLength(2)
    expect(seen.pbxproj.match(/CODE_SIGN_STYLE = Manual;/g)).toHaveLength(2)
    expect(seen.pbxproj.match(new RegExp(`CODE_SIGN_IDENTITY = ${CERT_SHA1};`, 'g'))).toHaveLength(2)
    expect(seen.pbxproj.match(/CURRENT_PROJECT_VERSION = 45;/g)).toHaveLength(2)
    expect(seen.pbxproj).not.toContain('iPhone Developer')
    expect(seen.pbxproj).not.toContain('sdk=iphoneos')
    expect(seen.pbxproj).toContain(`\t\t\tbuildSettings = {\n${DEBUG_SETTINGS(BUNDLE_ID)}\t\t\t};\n\t\t\tname = Debug;`)
    expect(seen.appInfo).toContain('<string>45</string>')
    expect(seen.extInfo).toContain('<string>$(CURRENT_PROJECT_VERSION)</string>')
    expect(seen.keychainExists).toBe(true)
    expect(seen.list).toEqual([keychain, OTHER_KEYCHAIN])
    expect(seen.profiles.sort()).toEqual([
      '0F0F0F0F-1111-2222-3333-444444444444.mobileprovision',
      '0F0F0F0F-1111-2222-3333-555555555555.mobileprovision',
    ])

    // The export options: App Store method, manual signing, one profile per bundle id, the team.
    expect(exportOptionsText).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>method</key>
\t<string>app-store-connect</string>
\t<key>manageAppVersionAndBuildNumber</key>
\t<false/>
\t<key>signingStyle</key>
\t<string>manual</string>
\t<key>signingCertificate</key>
\t<string>${CERT_SHA1}</string>
\t<key>teamID</key>
\t<string>${TEAM}</string>
\t<key>provisioningProfiles</key>
\t<dict>
\t\t<key>${BUNDLE_ID}</key>
\t\t<string>Torq ${BUNDLE_ID}</string>
\t\t<key>${EXT_ID}</key>
\t\t<string>Torq ${EXT_ID}</string>
\t</dict>
</dict>
</plist>
`)

    // The keychain: passwords on standard input only, the login keychain never named, then everything undone.
    const password = keychainPassword()
    expect(password.length).toBeGreaterThan(20)
    for (const call of securityCalls) {
      expect(call.argv.join(' ')).not.toContain(password)
      expect(call.argv.join(' ')).not.toContain(P12_PASSWORD)
    }
    // Only Torq's own file is ever deleted or given a password; the login keychain is only kept in the list.
    for (const call of securityCalls.filter((item) => item.argv[1] === 'delete-keychain'))
      expect(call.argv[2]).toBe(keychain)
    expect(securityCalls.filter((call) => call.input?.includes('login.keychain'))).toEqual([])
    const inputs = securityCalls.filter((call) => call.argv[1] === '-i').map((call) => call.input?.split(' ')[0])
    expect(inputs).toEqual(['create-keychain', 'unlock-keychain', 'import', 'set-key-partition-list'])
    const imported = securityCalls.find((call) => call.input?.startsWith('import'))?.input as string
    expect(imported).toContain('"-T" "/usr/bin/codesign" "-T" "/usr/bin/security"')
    expect(imported).toContain(`"-P" "${P12_PASSWORD}"`)
    expect(securityCalls.find((call) => call.input?.startsWith('set-key-partition-list'))?.input).toContain(
      '"apple-tool:,apple:,codesign:"',
    )
    expect(securityCalls.some((call) => call.argv.includes('-lut') && call.argv.includes('3600'))).toBe(true)
    expect(searchList).toEqual([OTHER_KEYCHAIN])
    expect(existsSync(keychain)).toBe(false)
    expect(readdirSync(join(p.tmp, 'Library/MobileDevice/Provisioning Profiles'))).toEqual([])
    expectRestored(p)
    expect(sessionFolders(p)).toEqual([])
    expect(sessionRecords(p)).toEqual([])

    // The file, its copy, the registration and the report.
    const report = JSON.parse(run.out[0] as string) as Record<string, unknown>
    expect(report).toMatchObject({
      platform: 'ios',
      artifact: join(p.root, '.torq/builds/ios-2.4.0-45.ipa'),
      version: '2.4.0',
      buildNumber: 45,
      frameworkId: RN_ID,
      registered: true,
      upload: null,
    })
    expect(existsSync(report.artifact as string)).toBe(true)
    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({ platform: 'ios', binaryVersion: '2.4.0/45' })
    expect(numberRequests).toEqual([{ floor: 1 }])
    expect(run.err.join('\n')).toContain('** ARCHIVE started **')
    expect(run.printed).toContain('  ios 2.4.0, build 45, sha256 ')
    expectNoSecret(run.printed, run.sent)
  })

  test('a missing profile is named, and nothing is built, changed or numbered', async () => {
    const p = await project({ profiles: [BUNDLE_ID] })
    const run = await torq(p, ['build', '--platform', 'ios'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain(`no provisioning profile is stored for ${EXT_ID} (target ShareExt)`)
    expect(numberRequests).toEqual([])
    expect(archiveCalls).toEqual([])
    expect(securityCalls).toEqual([])
    expectRestored(p)
    expect(sessionFolders(p)).toEqual([])
  })

  test('a profile that does not trust the stored certificate, and a missing certificate, are refused before a number', async () => {
    const p = await project()
    const store = JSON.parse(readFileSync(join(p.root, '.torq/store/ios/distribution.json'), 'utf8'))
    await writeStore(p.root, 'ios', { 'distribution.json': JSON.stringify({ ...store, sha1: 'ab'.repeat(20) }) })
    const run = await torq(p, ['build', '--platform', 'ios'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('does not trust the stored certificate')
    expect(numberRequests).toEqual([])

    const bare = await project({ certificate: false })
    const none = await torq(bare, ['build', '--platform', 'ios'])
    expect(none.err.join('\n')).toContain('no distribution certificate is stored')
    expect(numberRequests).toEqual([])
  })

  test('an .ipa with a wrong build number is refused, for the extension and for the app, and files are restored', async () => {
    const p = await project()
    ipaBuilds = { ext: '44' }
    const run = await torq(p, ['build', '--platform', 'ios'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('ShareExt.appex has CFBundleVersion 44, not 45')
    expect(registered).toEqual([])
    expect(existsSync(join(p.root, '.torq/builds'))).toBe(false)
    expectRestored(p)
    expect(searchList).toEqual([OTHER_KEYCHAIN])

    // The app's own file, as `writeRnIpa` makes it.
    ipaBuilds = {}
    const wrong = await writeRnIpa(p.tmp, { plist: new TextEncoder().encode(infoPlist({ id: BUNDLE_ID, build: '7' })) })
    const { checkIpa } = await import('../src/ship/build-ios')
    await expect(checkIpa(wrong, 45, 'react-native')).rejects.toThrow('Example.app has CFBundleVersion 7, not 45')
  })

  test('tracked files, profiles and the keychain are undone after a failed archive', async () => {
    const p = await project()
    archiveExit = 65
    const run = await torq(p, ['build', '--platform', 'ios'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('xcodebuild archive failed (exit 65)')
    // The settings had been written when it failed.
    expect((snapshot as unknown as Snapshot).pbxproj).toContain('CODE_SIGN_STYLE = Manual;')
    expectRestored(p)
    expect(searchList).toEqual([OTHER_KEYCHAIN])
    expect(readdirSync(join(p.tmp, 'Library/MobileDevice/Provisioning Profiles'))).toEqual([])
    expect(readdirSync(join(p.tmp, 'Library/Developer/Xcode/UserData/Provisioning Profiles'))).toEqual([])
    expect(sessionFolders(p)).toEqual([])
    expect(sessionRecords(p)).toEqual([])
    expect(registered).toEqual([])
    expectNoSecret(run.printed, run.sent)
  })

  test('a profile file that already exists is left alone, and only files Torq made are removed', async () => {
    const p = await project()
    const folder = join(p.tmp, 'Library/MobileDevice/Provisioning Profiles')
    mkdirSync(folder, { recursive: true })
    const mine = join(folder, '0F0F0F0F-1111-2222-3333-444444444444.mobileprovision')
    writeFileSync(mine, 'the developer own copy')
    const run = await torq(p, ['build', '--platform', 'ios'])
    expect(run.code, run.printed).toBe(0)
    expect(readFileSync(mine, 'utf8')).toBe('the developer own copy')
    expect(readdirSync(folder)).toEqual(['0F0F0F0F-1111-2222-3333-444444444444.mobileprovision'])
  })

  test('a second live iOS session of this user is refused before anything runs', async () => {
    const p = await project()
    const other = await openSession(p.env, { ios: true })
    // Another live process: this test's parent.
    writeFileSync(
      other.record,
      JSON.stringify({ ...JSON.parse(readFileSync(other.record, 'utf8')), pid: process.ppid }),
    )
    const run = await torq(p, ['build', '--platform', 'ios'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('another iOS build of this user is running')
    expect(stepCalls).toEqual([])
    expect(numberRequests).toEqual([])
    expect(securityCalls).toEqual([])
    // Its folder and record are untouched, and only that one session is left.
    expect(existsSync(other.dir)).toBe(true)
    expect(sessionRecords(p)).toEqual([`${other.id}.json`])
    await closeSession(other)
    // With it gone the build runs.
    expect((await torq(p, ['build', '--platform', 'ios'])).code).toBe(0)
  })

  test('an Android session does not stop an iOS build', async () => {
    const p = await project()
    const android = await openSession(p.env)
    writeFileSync(
      android.record,
      JSON.stringify({ ...JSON.parse(readFileSync(android.record, 'utf8')), pid: process.ppid }),
    )
    expect((await torq(p, ['build', '--platform', 'ios'])).code).toBe(0)
    await closeSession(android)
  })

  test('Xcode below the framework minimum is refused, and a missing Xcode is named', async () => {
    const p = await project()
    expect(MIN_XCODE).toEqual({ 'nitro-ui': 27, 'react-native': null })
    expect(xcodeMajor('Xcode 27.0\nBuild version 1')).toBe(27)
    xcodeVersion = ''
    const none = await torq(p, ['build', '--platform', 'ios'])
    expect(none.err.join('\n')).toContain('Xcode was not found')
    expect(numberRequests).toEqual([])
  })

  test('--scheme overrides the scheme', async () => {
    const p = await project()
    const run = await torq(p, ['build', '--platform', 'ios', '--scheme', 'Example-Release'])
    expect(run.code, run.printed).toBe(0)
    expect(archiveCalls[0]?.argv[archiveCalls[0].argv.indexOf('-scheme') + 1]).toBe('Example-Release')
    expect(toolCalls.find((argv) => argv[1] === '-showBuildSettings')).toContain('Example-Release')
  })

  test('with --submit, an app without ITSAppUsesNonExemptEncryption is refused before a number, and so is a missing key', async () => {
    const p = await project({ asc: true })
    const run = await torq(p, ['build', '--platform', 'ios', '--submit'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('ITSAppUsesNonExemptEncryption')
    expect(numberRequests).toEqual([])
    expect(securityCalls).toEqual([])

    const noKey = await project({ encryption: false })
    const missing = await torq(noKey, ['build', '--platform', 'ios', '--submit'])
    expect(missing.err.join('\n')).toContain('no App Store Connect key is stored')
    expect(numberRequests).toEqual([])
  })

  test('with --submit, the build is uploaded and its report joins the JSON', async () => {
    const p = await project({ asc: true, encryption: false })
    const apple = fakeApple()
    // The first read is the store's highest build (44); later reads are Apple processing build 45.
    apple.answer('GET builds', { fixture: 'builds' }, { fixture: 'build-valid' })
    const run = await torq(p, ['build', '--platform', 'ios', '--submit', '--json'], { apple })
    expect(run.code, run.printed).toBe(0)
    expect(numberRequests).toEqual([{ floor: 44 }])
    const report = JSON.parse(run.out[0] as string) as { buildNumber: number; upload: Record<string, unknown> }
    expect(report.buildNumber).toBe(45)
    expect(report.upload).toMatchObject({ result: 'uploaded', buildNumber: 45, bundleId: BUNDLE_ID })
    expect(uploads[0]).toMatchObject({ platform: 'ios', buildNumber: 45, store: 'app_store', state: 'ready' })
    expect(run.printed).not.toContain(ecPem.trim())
  })

  test('the variable form of the store is written to the session folder and removed with it', async () => {
    const p = await project({ asc: true })
    const { readStore } = await import('../src/ship/store')
    const value = packStore(await readStore(p.root, 'ios', {}))
    rmSync(join(p.root, '.torq/store'), { recursive: true })
    const run = await torq(p, ['build', '--platform', 'ios'], { env: { ...p.env, TORQ_STORE_IOS: value } })
    expect(run.code, run.printed).toBe(0)
    expect(sessionFolders(p)).toEqual([])
    expectNoSecret(run.printed, run.sent)
    expect(run.printed).not.toContain(value)
  })
})

describe('the Xcode project', () => {
  test('signed targets come from the build settings, and pods are left out', async () => {
    const p = await project()
    const targets = await readTargets(
      { flag: '-workspace', path: join(p.root, 'ios/Example.xcworkspace'), scheme: 'Example' },
      {},
      ship.tool,
    )
    expect(targets.map((target) => [target.name, target.bundleId, target.app])).toEqual([
      ['Example', BUNDLE_ID, true],
      ['ShareExt', EXT_ID, false],
    ])
    expect(mainTarget(targets).name).toBe('Example')
    expect(targets[0]?.infoPlist).toBe(join(p.root, 'ios/Example/Info.plist'))
  })

  test("the version is the Info.plist's literal one, as Expo's prebuild writes it, else MARKETING_VERSION", async () => {
    const p = await project()
    const plist = join(p.root, 'ios/Example/Info.plist')
    const version = async () =>
      mainTarget(
        await readTargets(
          { flag: '-workspace', path: join(p.root, 'ios/Example.xcworkspace'), scheme: 'Example' },
          {},
          ship.tool,
        ),
      ).marketingVersion
    // Expo: the config's version in Info.plist, and MARKETING_VERSION (2.4.0 here) left as it was.
    writeFileSync(plist, readFileSync(plist, 'utf8').replace('<string>2.4.0</string>', '<string>0.3.0</string>'))
    expect(await version()).toBe('0.3.0')
    writeFileSync(
      plist,
      readFileSync(plist, 'utf8').replace('<string>0.3.0</string>', '<string>$(MARKETING_VERSION)</string>'),
    )
    expect(await version()).toBe('2.4.0')
  })

  test('setReleaseSettings changes only the named target Release block', async () => {
    const text = pbxproj()
    const changed = setReleaseSettings(text, 'ShareExt', { DEVELOPMENT_TEAM: TEAM, CURRENT_PROJECT_VERSION: '7' }, [
      'CODE_SIGN_IDENTITY',
    ])
    const lines = (value: string) => value.split('\n')
    const diff = lines(changed).filter((line) => !lines(text).includes(line))
    expect(diff).toEqual([`\t\t\t\tDEVELOPMENT_TEAM = ${TEAM};`, '\t\t\t\tCURRENT_PROJECT_VERSION = 7;'])
    expect(() => setReleaseSettings(text, 'Nope', {})).toThrow('no native target named Nope')
  })
})

describe('session records of an iOS build', () => {
  const env = () => ({ HOME: currentProject.tmp, TMPDIR: currentProject.tmp, PATH: '/usr/bin' })

  test('recovery of a dead session puts back files, removes only its profile files and its keychain from the list', async () => {
    const p = await project()
    const session = await openSession(env(), { ios: true })
    const tracked = join(p.root, PBX)
    await recordFile(session, tracked, readFileSync(tracked))
    writeFileSync(tracked, 'changed by the build')
    const profile = join(p.tmp, 'a.mobileprovision')
    writeFileSync(profile, 'x')
    await recordProfile(session, profile)
    const keychain = join(session.dir, 'torq.keychain-db')
    await recordKeychain(session, keychain)
    writeFileSync(keychain, '')
    // Another tool added an entry while the session ran.
    searchList = [keychain, OTHER_KEYCHAIN, '/Users/someone/added-later.keychain-db']
    const dead = Bun.spawnSync(['true']).pid
    writeFileSync(session.record, JSON.stringify({ ...JSON.parse(readFileSync(session.record, 'utf8')), pid: dead }))

    expect(await recoverSessions(env(), security)).toEqual([session.id])
    expect(readFileSync(tracked, 'utf8')).toBe(p.originals[PBX] as string)
    expect(existsSync(profile)).toBe(false)
    expect(searchList).toEqual([OTHER_KEYCHAIN, '/Users/someone/added-later.keychain-db'])
    expect(existsSync(session.dir)).toBe(false)
    expect(existsSync(session.record)).toBe(false)
  })

  test('a record that names a path Torq does not make restores and deletes nothing', async () => {
    const p = await project()
    const session = await openSession(env(), { ios: true })
    const victim = join(p.tmp, 'notes.txt')
    writeFileSync(victim, 'keep')
    writeFileSync(
      session.record,
      JSON.stringify({
        ...JSON.parse(readFileSync(session.record, 'utf8')),
        pid: Bun.spawnSync(['true']).pid,
        profiles: [victim],
        files: [{ path: victim, original: Buffer.from('overwritten').toString('base64') }],
        keychain: victim,
      }),
    )
    await recoverSessions(env(), security)
    expect(readFileSync(victim, 'utf8')).toBe('keep')
    expect(securityCalls).toEqual([])
  })
})
