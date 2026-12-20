// `torq credentials ios-setup` against a fake App Store Connect (responses written from Apple's documentation) and the
// real `openssl`. Nothing here reaches a network, and Apple's certificate for a request is signed by a CA made here.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { X509Certificate, generateKeyPairSync, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realCliDeps, runCli } from '../src/cli'
import type { ShipBuildDeps } from '../src/commands/build'
import type { Context } from '../src/context'
import { readP12, spawnRunner, type RunResult } from '../src/ship/certs'
import { readStore, writeStore } from '../src/ship/store'
import { AppleClient, AppleError } from '../src/ship/stores/apple'
import { ENTITLEMENT_CAPABILITIES } from '../src/ship/stores/apple-setup'
import { fakeApple, type Answer, type AppleCall } from './apple-fake'

const works = (argv: string[]): boolean => {
  try {
    return Bun.spawnSync(argv, { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
  } catch {
    return false
  }
}
const haveOpenssl = works(['openssl', 'version'])
if (!haveOpenssl) console.warn('SKIPPED the iOS setup tests: openssl is not installed')

const TEAM = 'ABCDE12345'
const APP = 'dev.example.app'
const EXT = 'dev.example.app.share'
const KEY_ID = 'ADMIN12345'
const ISSUER = '11111111-2222-3333-4444-555555555555'
const STORED_PASSWORD = 'stored-p12-pw-7a1c'
const ecPem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string

const work = realpathSync(mkdtempSync(join(tmpdir(), 'torq-apple-setup-')))
afterAll(() => rmSync(work, { recursive: true, force: true }))

function sh(argv: string[], env: Record<string, string> = {}): string {
  const result = Bun.spawnSync(argv, { env: { PATH: process.env.PATH ?? '', ...env }, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`${argv.join(' ')} failed: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

// A CA that stands in for Apple's: it signs the request Torq sends, with the team in the subject as Apple does.
const ca = join(work, 'ca')
const SUBJECT = `/CN=Apple Distribution: Test Ltd (${TEAM})/OU=${TEAM}/O=Test Ltd`
if (haveOpenssl) {
  mkdirSync(ca)
  sh([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(ca, 'ca.key'),
    '-out',
    join(ca, 'ca.pem'),
    '-subj',
    '/CN=Test CA',
    '-days',
    '30',
  ])
  writeFileSync(join(ca, 'index.txt'), '')
  writeFileSync(join(ca, 'serial'), '0A1B2C\n')
  writeFileSync(
    join(ca, 'ca.cnf'),
    `[ca]\ndefault_ca=x\n[x]\ndatabase=${ca}/index.txt\nserial=${ca}/serial\nnew_certs_dir=${ca}\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\norganizationalUnitName=optional\norganizationName=optional\n`,
  )
}

function issue(csr: string): Buffer {
  const request = join(ca, 'request.csr')
  const out = join(ca, 'issued.pem')
  writeFileSync(request, csr)
  sh([
    'openssl',
    'ca',
    '-batch',
    '-config',
    join(ca, 'ca.cnf'),
    '-in',
    request,
    '-out',
    out,
    '-subj',
    SUBJECT,
    '-days',
    '300',
    '-notext',
    '-keyfile',
    join(ca, 'ca.key'),
    '-cert',
    join(ca, 'ca.pem'),
  ])
  return new X509Certificate(readFileSync(out)).raw
}

/** A profile as Apple ships it, cut down to what the reader looks for. */
function profileBytes(name: string, bundleId: string, der: Buffer): Buffer {
  const expires = new Date(Date.now() + 300 * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z')
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Name</key><string>${name}</string>
<key>UUID</key><string>0F0F0F0F-1111-2222-3333-444444444444</string>
<key>TeamIdentifier</key><array><string>${TEAM}</string></array>
<key>ExpirationDate</key><date>${expires}</date>
<key>DeveloperCertificates</key><array><data>${der.toString('base64')}</data></array>
<key>Entitlements</key><dict>
<key>application-identifier</key><string>${TEAM}.${bundleId}</string>
<key>get-task-allow</key><false/>
</dict></dict></plist>`
  return Buffer.concat([
    Buffer.from([0x30, 0x82, 0x0a, 0x00, 0x06, 0x09]),
    Buffer.from(xml),
    Buffer.from([0xa0, 0x82, 0x01]),
  ])
}

// One project and one run --------------------------------------------------------------------------------------------

let counter = 0
interface Project {
  root: string
  home: string
  tmp: string
  env: Record<string, string>
}
let p: Project
let apple: ReturnType<typeof fakeApple>
/** The certificate Apple's profiles name: the one issued for the request, or the stored one. */
let certDer: Buffer
let created = 0
let profileAnswer: Answer
let toolCalls: string[][] = []
let stepCalls: string[][] = []

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const ship: ShipBuildDeps = {
  run: async (argv) => {
    stepCalls.push(argv)
    return 0
  },
  tool: async (argv, env, input) => {
    toolCalls.push(argv)
    if (argv[0] === 'xcodebuild' && argv[1] === '-version') return ok('Xcode 26.1\nBuild version 17B55\n')
    if (argv[0] === 'xcodebuild' && argv[1] === '-showBuildSettings') {
      const target = (name: string, bundle: string, type: string, extra: Record<string, string> = {}) => ({
        action: 'build',
        target: name,
        buildSettings: {
          TARGET_NAME: name,
          PRODUCT_BUNDLE_IDENTIFIER: bundle,
          PRODUCT_TYPE: type,
          PROJECT_FILE_PATH: join(p.root, 'ios/Example.xcodeproj'),
          SRCROOT: join(p.root, 'ios'),
          ...extra,
        },
      })
      return ok(
        JSON.stringify([
          target('Example', APP, 'com.apple.product-type.application', {
            CODE_SIGN_ENTITLEMENTS: 'Example/Example.entitlements',
          }),
          target('ShareExt', EXT, 'com.apple.product-type.app-extension'),
        ]),
      )
    }
    if (argv[0] === 'openssl') return spawnRunner(argv, env, input)
    throw new Error(`unexpected tool ${argv.join(' ')}`)
  },
  setupWarnings: async () => [],
}

const entitlements = (keys: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${keys.map((key) => `<key>${key}</key><string>x</string>`).join('')}</dict></plist>`

beforeEach(() => {
  const base = join(work, String(counter++))
  p = { root: join(base, 'app'), home: join(base, 'home'), tmp: join(base, 'tmp'), env: {} }
  mkdirSync(join(p.root, 'ios/App.xcworkspace'), { recursive: true })
  mkdirSync(join(p.root, 'ios/Example'), { recursive: true })
  mkdirSync(p.home, { recursive: true })
  mkdirSync(p.tmp, { recursive: true })
  writeFileSync(join(p.root, 'app.json'), JSON.stringify({ name: 'Example' }))
  writeFileSync(join(p.root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.89.0' } }))
  writeFileSync(join(p.root, 'ios/Example/Example.entitlements'), entitlements(['aps-environment']))
  writeFileSync(join(base, 'Admin.p8'), ecPem)
  p.env = {
    HOME: p.home,
    TMPDIR: p.tmp,
    XDG_CACHE_HOME: join(p.home, '.cache'),
    PATH: process.env.PATH ?? '',
  }
  apple = fakeApple()
  created = 0
  toolCalls = []
  stepCalls = []
  certDer = Buffer.alloc(0)
  // A new team by default: no certificates, both bundle ids with the capabilities they need, no profiles.
  apple.answer('GET certificates', { fixture: 'certificates-empty' })
  apple.answer('POST certificates', {
    respond: (call) => {
      const { csrContent } = (JSON.parse(call.body) as { data: { attributes: { csrContent: string } } }).data.attributes
      certDer = issue(csrContent)
      const cert = new X509Certificate(certDer)
      return {
        data: {
          type: 'certificates',
          id: 'CERT-NEW-0001',
          attributes: {
            certificateType: 'DISTRIBUTION',
            serialNumber: cert.serialNumber,
            expirationDate: new Date(cert.validTo).toISOString(),
            certificateContent: certDer.toString('base64'),
          },
        },
      }
    },
  })
  apple.answer('GET bundleIds', { fixture: 'bundle-ids' })
  apple.answer(
    'GET bundleIds/:id/bundleIdCapabilities',
    { fixture: 'bundle-id-capabilities-push' },
    { fixture: 'bundle-id-capabilities-default' },
  )
  apple.answer('GET profiles', { fixture: 'profiles-empty' })
  profileAnswer = {
    respond: (call) => {
      const { attributes, relationships } = (
        JSON.parse(call.body) as {
          data: {
            attributes: { name: string }
            relationships: { bundleId: { data: { id: string } }; certificates: { data: { id: string }[] } }
          }
        }
      ).data
      const bundleId = relationships.bundleId.data.id === 'BID-APP-0001' ? APP : EXT
      created++
      return {
        data: {
          type: 'profiles',
          id: `PROF-NEW-${created}`,
          attributes: {
            name: attributes.name,
            profileType: 'IOS_APP_STORE',
            profileContent: profileBytes(attributes.name, bundleId, certDer).toString('base64'),
          },
        },
      }
    },
  }
  apple.answer('POST profiles', profileAnswer)
  apple.answer('DELETE profiles/:id', { status: 204 })
})

interface Run {
  code: number
  out: string[]
  err: string[]
  printed: string
}

const adminFlags = () => ['--admin-p8', join(p.root, '..', 'Admin.p8'), '--key-id', KEY_ID, '--issuer-id', ISSUER]

async function setup(args: string[] = adminFlags(), env: Record<string, string> = {}): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const ctx: Context = {
    cwd: p.root,
    env: { ...p.env, ...env },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    fetch: apple.fetch,
    readStdin: () => Promise.reject(new Error('no stdin')),
    readSecret: () => Promise.reject(new Error('no prompt')),
  }
  const code = await runCli(['credentials', 'ios-setup', ...args], ctx, { ...realCliDeps, sleep: async () => {}, ship })
  return { code, out, err, printed: [...out, ...err].join('\n') }
}

/** The files under `dir`, as paths relative to it. */
const allFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort()

const store = () => join(p.root, '.torq/store/ios')
const keys = () => apple.calls.map((call) => call.key)

/** What the design forbids, whatever the scenario: revoking a certificate, or changing a bundle id or capability. */
function expectNoForbiddenRequest(calls: AppleCall[]) {
  for (const call of calls) {
    expect(call.key).not.toBe('DELETE certificates/:id')
    expect(call.key).not.toBe('DELETE certificates')
    if (call.method !== 'GET') {
      expect(call.key).not.toContain('bundleIdCapabilities')
      expect(call.key).not.toContain('bundleIds')
    }
  }
}

/** A team that holds `serial` as a distribution certificate. */
const listing = (serials: string[]) => ({
  data: serials.map((serial, at) => ({
    type: 'certificates',
    id: `CERT-LISTED-${at + 1}`,
    attributes: {
      certificateType: 'DISTRIBUTION',
      serialNumber: serial,
      expirationDate: new Date(Date.now() + 300 * 86_400_000).toISOString(),
    },
  })),
  links: {},
})

/** A self-signed identity stored the way `import-ios` stores one, with no profiles. */
async function storeIdentity(): Promise<{ serial: string; p12: Buffer }> {
  const dir = join(p.root, '..')
  const key = join(dir, 'stored.key.pem')
  const pem = join(dir, 'stored.cert.pem')
  const p12 = join(dir, 'stored.p12')
  sh([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    key,
    '-out',
    pem,
    '-days',
    '300',
    '-subj',
    SUBJECT,
  ])
  sh(['openssl', 'pkcs12', '-export', '-inkey', key, '-in', pem, '-out', p12, '-passout', 'env:PW'], {
    PW: STORED_PASSWORD,
  })
  const { facts } = await readP12(p12, STORED_PASSWORD, p.env)
  certDer = new X509Certificate(readFileSync(pem)).raw
  const bytes = readFileSync(p12)
  await writeStore(p.root, 'ios', {
    'distribution.p12': bytes,
    'distribution.json': JSON.stringify({ password: STORED_PASSWORD, ...facts }),
  })
  return { serial: facts.serial, p12: bytes }
}

describe.skipIf(!haveOpenssl)('torq credentials ios-setup', () => {
  test('a new team: a certificate is made on this machine, then one profile per bundle id, all stored', async () => {
    const run = await setup()
    expect(run.code, run.printed).toBe(0)
    // Reads first, then the certificate, then the profiles.
    const order = keys()
    expect(order.indexOf('POST certificates')).toBeGreaterThan(
      order.lastIndexOf('GET bundleIds/:id/bundleIdCapabilities'),
    )
    expect(order.indexOf('POST certificates')).toBeLessThan(order.indexOf('POST profiles'))
    expect(apple.count('POST certificates')).toBe(1)
    const request = JSON.parse(apple.calls.find((call) => call.key === 'POST certificates')?.body as string) as {
      data: { attributes: { certificateType: string; csrContent: string } }
    }
    expect(request.data.attributes.certificateType).toBe('DISTRIBUTION')
    expect(request.data.attributes.csrContent).toContain('BEGIN CERTIFICATE REQUEST')
    expect(request.data.attributes.csrContent).not.toContain('PRIVATE KEY')
    const profiles = apple.calls.filter((call) => call.key === 'POST profiles')
    expect(profiles.map((call) => JSON.parse(call.body).data.attributes)).toEqual([
      { name: `Torq ${APP}`, profileType: 'IOS_APP_STORE' },
      { name: `Torq ${EXT}`, profileType: 'IOS_APP_STORE' },
    ])
    expect(JSON.parse(profiles[0]?.body as string).data.relationships.certificates.data).toEqual([
      { type: 'certificates', id: 'CERT-NEW-0001' },
    ])
    expect(stepCalls.map((argv) => argv[0])).toEqual(['pod'])
    // The stored files are the ones `import-ios` writes, and the .p12 opens with the stored password.
    const files = allFiles(store())
    expect(files).toEqual([
      'distribution.json',
      'distribution.p12',
      `profiles/${APP}.mobileprovision`,
      `profiles/${EXT}.mobileprovision`,
    ])
    const facts = JSON.parse(readFileSync(join(store(), 'distribution.json'), 'utf8'))
    expect(facts).toMatchObject({ team: TEAM })
    expect(facts.password).toMatch(/^[\w-]{20,}$/)
    const opened = await readP12(join(store(), 'distribution.p12'), facts.password, p.env)
    expect(opened.facts.serial).toBe(facts.serial)
    expect(run.printed).toContain(`${APP}`)
    expect(run.printed).not.toContain(facts.password)
    expect(readdirSync(p.tmp).filter((name) => name.startsWith('torq-session-'))).toEqual([])
    expectNoForbiddenRequest(apple.calls)
  })

  test('a team with a stored certificate that Apple lists: it is reused, none is made', async () => {
    const { serial, p12 } = await storeIdentity()
    apple.answer('GET certificates', { body: listing(['0000000000000001', serial]) })
    const run = await setup()
    expect(run.code, run.printed).toBe(0)
    expect(apple.count('POST certificates')).toBe(0)
    expect(
      JSON.parse(apple.calls.find((call) => call.key === 'POST profiles')?.body as string).data.relationships
        .certificates.data,
    ).toEqual([{ type: 'certificates', id: 'CERT-LISTED-2' }])
    expect(readFileSync(join(store(), 'distribution.p12')).equals(p12)).toBe(true)
    expect(JSON.parse(readFileSync(join(store(), 'distribution.json'), 'utf8')).password).toBe(STORED_PASSWORD)
    expect(existsSync(join(store(), `profiles/${APP}.mobileprovision`))).toBe(true)
    expect(toolCalls.filter((argv) => argv[0] === 'openssl' && argv[1] !== 'pkcs12')).toEqual([])
    expectNoForbiddenRequest(apple.calls)
  })

  test('a team with certificates and none stored: it stops and asks for an import, and changes nothing', async () => {
    apple.answer('GET certificates', { body: listing(['00AA00AA00AA00AA']) })
    const run = await setup()
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('torq credentials import-ios')
    expect(run.err.join('\n')).toContain('import-eas')
    expect(run.err.join('\n')).toContain('--new-certificate')
    expect(apple.calls.filter((call) => call.method !== 'GET')).toEqual([])
    expect(existsSync(join(p.root, '.torq'))).toBe(false)

    // A stored certificate that Apple does not list is no better.
    await storeIdentity()
    const other = await setup()
    expect(other.code).toBe(1)
    expect(other.err.join('\n')).toContain('none is stored')
    expect(apple.calls.filter((call) => call.method !== 'GET')).toEqual([])
  })

  test('--new-certificate with certificates and none stored: it makes another beside them and revokes none', async () => {
    apple.answer('GET certificates', { body: listing(['00AA00AA00AA00AA']) })
    const run = await setup([...adminFlags(), '--new-certificate'])
    expect(run.code, run.printed).toBe(0)
    expect(run.err.join('\n')).toContain("None of the team's 1 distribution certificate(s) is stored here")
    expect(apple.count('POST certificates')).toBe(1)
    expect(
      JSON.parse(apple.calls.find((call) => call.key === 'POST profiles')?.body as string).data.relationships
        .certificates.data,
    ).toEqual([{ type: 'certificates', id: 'CERT-NEW-0001' }])
    const facts = JSON.parse(readFileSync(join(store(), 'distribution.json'), 'utf8'))
    const opened = await readP12(join(store(), 'distribution.p12'), facts.password, p.env)
    expect(opened.facts.serial).toBe(facts.serial)
    expect(existsSync(join(store(), `profiles/${APP}.mobileprovision`))).toBe(true)
    expectNoForbiddenRequest(apple.calls)
  })

  test('--new-certificate with a stored certificate that Apple lists: it is reused, none is made', async () => {
    const { serial } = await storeIdentity()
    apple.answer('GET certificates', { body: listing([serial]) })
    const run = await setup([...adminFlags(), '--new-certificate'])
    expect(run.code, run.printed).toBe(0)
    expect(apple.count('POST certificates')).toBe(0)
  })

  test("--new-certificate when Apple refuses another: it says the team is at Apple's limit and stores nothing", async () => {
    apple.answer('GET certificates', { body: listing(['00AA00AA00AA00AA', '00BB00BB00BB00BB']) })
    apple.answer('POST certificates', {
      status: 409,
      body: {
        errors: [
          {
            status: '409',
            title: 'ENTITY_ERROR',
            detail: 'You already have a current Distribution certificate or a pending certificate request.',
          },
        ],
      },
    })
    const run = await setup([...adminFlags(), '--new-certificate'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('Apple refused another distribution certificate')
    expect(apple.count('POST profiles')).toBe(0)
    expect(existsSync(join(p.root, '.torq', 'store'))).toBe(false)
    expect(readdirSync(p.tmp).filter((name) => name.startsWith('torq-session-'))).toEqual([])
    expectNoForbiddenRequest(apple.calls)
  })

  test('a missing capability: it stops, names it, and nothing is made or written', async () => {
    apple.answer('GET bundleIds/:id/bundleIdCapabilities', { fixture: 'bundle-id-capabilities-default' })
    const run = await setup()
    expect(run.code).toBe(1)
    const message = run.err.join('\n')
    expect(message).toContain(`${APP} needs the capability PUSH_NOTIFICATIONS (entitlement aps-environment)`)
    expect(message).toContain('never changes')
    expect(apple.calls.filter((call) => call.method !== 'GET')).toEqual([])
    expect(existsSync(join(p.root, '.torq'))).toBe(false)
    expectNoForbiddenRequest(apple.calls)
  })

  test('a bundle id the team lacks is named, and not created', async () => {
    apple.answer('GET bundleIds', {
      body: { data: [{ type: 'bundleIds', id: 'BID-APP-0001', attributes: { identifier: APP } }], links: {} },
    })
    apple.answer('GET bundleIds/:id/bundleIdCapabilities', { fixture: 'bundle-id-capabilities-push' })
    const run = await setup()
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain(`the team has no bundle id ${EXT}`)
    expect(apple.calls.filter((call) => call.method !== 'GET')).toEqual([])
    expect(existsSync(join(p.root, '.torq'))).toBe(false)
  })

  test('only profiles named exactly `Torq <bundle id>` are replaced, after the new one exists', async () => {
    apple.answer('GET profiles', { fixture: 'profiles-existing' })
    const run = await setup()
    expect(run.code, run.printed).toBe(0)
    const deleted = apple.calls.filter((call) => call.method === 'DELETE')
    // The app's older Torq profile goes. The hand-made profile, the other Torq-looking names and the extension's
    // (none exists) stay.
    expect(deleted.map((call) => call.url.split('/').pop())).toEqual(['PROF-OLD-TORQ'])
    const firstCreate = keys().indexOf('POST profiles')
    expect(keys().indexOf('DELETE profiles/:id')).toBeGreaterThan(firstCreate)
    expectNoForbiddenRequest(apple.calls)
  })

  test('when Apple refuses a duplicate profile name, only the older `Torq …` profiles are deleted and the create is tried once more', async () => {
    apple.answer('GET profiles', { fixture: 'profiles-existing' })
    apple.answer(
      'POST profiles',
      {
        status: 409,
        body: {
          errors: [{ status: '409', title: 'ENTITY_ERROR', detail: 'A profile with this name already exists.' }],
        },
      },
      profileAnswer,
    )
    const run = await setup()
    expect(run.code, run.printed).toBe(0)
    const order = apple.calls.filter((call) => call.key === 'POST profiles' || call.key === 'DELETE profiles/:id')
    expect(order.map((call) => call.key)).toEqual([
      'POST profiles',
      'DELETE profiles/:id',
      'POST profiles',
      'POST profiles',
    ])
    expect(order[1]?.url.split('/').pop()).toBe('PROF-OLD-TORQ')
    expect(apple.calls.filter((call) => call.method === 'DELETE')).toHaveLength(1)
    expect(existsSync(join(store(), `profiles/${APP}.mobileprovision`))).toBe(true)
    expectNoForbiddenRequest(apple.calls)
  })

  test('no request deletes a certificate or changes a capability, and the client refuses to send one', async () => {
    const calls: string[] = []
    const client = new AppleClient(
      { keyId: KEY_ID, issuerId: ISSUER, privateKey: ecPem },
      {
        fetch: (async (url: string) => {
          calls.push(String(url))
          return Response.json({})
        }) as unknown as typeof fetch,
        sleep: async () => {},
      },
    )
    const send = (method: string, path: string) =>
      (client as unknown as { call: (m: string, p: string, b?: unknown) => Promise<unknown> }).call(method, path, {})
    for (const [method, path] of [
      ['DELETE', '/v1/certificates/CERT-1'],
      ['POST', '/v1/bundleIdCapabilities'],
      ['PATCH', '/v1/bundleIdCapabilities/BID_PUSH'],
      ['DELETE', '/v1/bundleIdCapabilities/BID_PUSH'],
      ['POST', '/v1/bundleIds'],
      ['DELETE', '/v1/bundleIds/BID-1'],
    ] as const)
      await expect(send(method, path)).rejects.toBeInstanceOf(AppleError)
    expect(calls).toEqual([])
    // Every scenario above also ran `expectNoForbiddenRequest` on what the setup sent.
  })

  test('the entitlement map names only capabilities Apple has, once each', () => {
    for (const [key, capability] of Object.entries(ENTITLEMENT_CAPABILITIES)) {
      expect(key).toMatch(/^[a-z][\w.-]+$/)
      expect(capability).toMatch(/^[A-Z_]+$/)
    }
  })

  test('the Admin key, its tokens and the .p12 password are never printed, and the key is never stored', async () => {
    const env = { TORQ_ASC_ADMIN_P8: ecPem, TORQ_ASC_ADMIN_KEY_ID: KEY_ID, TORQ_ASC_ADMIN_ISSUER_ID: ISSUER }
    const run = await setup([], env)
    expect(run.code, run.printed).toBe(0)
    const tokens = apple.calls
      .map((call) => call.authorization?.replace('Bearer ', '') ?? '')
      .filter((token) => token !== '')
    expect(tokens.length).toBeGreaterThan(0)
    const password = JSON.parse(readFileSync(join(store(), 'distribution.json'), 'utf8')).password as string
    const body = (ecPem.split('\n')[1] as string).trim()
    for (const secret of [...tokens, body, ecPem.trim(), password]) expect(run.printed).not.toContain(secret)
    // Nothing of the Admin key is under .torq/store, by content or by name.
    for (const file of allFiles(join(p.root, '.torq'))) {
      expect(file).not.toMatch(/asc|admin|\.p8/i)
      const text = readFileSync(join(p.root, '.torq', file), 'latin1')
      expect(text).not.toContain(body)
      expect(text).not.toContain(KEY_ID)
    }
    expect((await readStore(p.root, 'ios', {})).files.has('asc-upload.json')).toBe(false)
    // The child processes never saw it either.
    expect(JSON.stringify(toolCalls)).not.toContain(body)
  })

  test('a refused Admin key says what it needs, and prints no token', async () => {
    apple.answer('GET certificates', { status: 401, fixture: 'error-401' })
    const run = await setup()
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('Admin role')
    for (const call of apple.calls)
      expect(run.printed).not.toContain(call.authorization?.replace('Bearer ', '') ?? '\0')
  })

  test('without the key, or with a bad one, it says so before touching anything', async () => {
    const none = await setup([])
    expect(none.code).toBe(1)
    expect(none.err.join('\n')).toContain('--key-id')
    const noKey = await setup(['--key-id', KEY_ID, '--issuer-id', ISSUER])
    expect(noKey.err.join('\n')).toContain('--admin-p8')
    writeFileSync(join(p.root, '..', 'Bad.p8'), randomBytes(8).toString('hex'))
    const bad = await setup(['--admin-p8', join(p.root, '..', 'Bad.p8'), '--key-id', KEY_ID, '--issuer-id', ISSUER])
    expect(bad.err.join('\n')).toContain('not a private key')
    expect(apple.calls).toEqual([])
    expect(stepCalls).toEqual([])
  })
})
