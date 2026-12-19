import { afterAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { X509Certificate, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCli } from '../src/cli'
import type { Context } from '../src/context'
import { closeSession, openSession, recoverSessions, sessionsDir } from '../src/ship/session'
import { readKeystore, readP12, type Runner } from '../src/ship/certs'
import { materialise, readStore, writeStore } from '../src/ship/store'

const work = mkdtempSync(join(tmpdir(), 'torq-credentials-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))

// Keys made here, never real ones.
const ecPem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string
const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string
const body = (pem: string) => (pem.split('\n')[1] as string).trim()
const KEY_ID = 'ABCDE12345'
const ISSUER = '11111111-2222-3333-4444-555555555555'
const account = {
  type: 'service_account',
  client_email: 'torq@example.iam.gserviceaccount.com',
  private_key: rsaPem,
  private_key_id: 'abcdef0123456789abcdef0123456789abcdef01',
}

let counter = 0
let root = ''
let home = ''
let tmp = ''

beforeEach(() => {
  const base = join(work, String(counter++))
  root = join(base, 'app')
  home = join(base, 'home')
  tmp = join(base, 'tmp')
  for (const dir of [root, home, tmp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, 'app.json'), JSON.stringify({ name: 'App' }))
  writeFileSync(join(base, 'AuthKey.p8'), ecPem)
  writeFileSync(join(base, 'play.json'), JSON.stringify(account))
})

interface Run {
  code: number
  out: string[]
  err: string[]
  all: string
}

async function torq(args: string[], options: { env?: Record<string, string>; terminal?: boolean } = {}): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const ctx: Context = {
    cwd: root,
    env: {
      TORQ_EXPERIMENTAL_SHIP: '1',
      HOME: home,
      TMPDIR: tmp,
      XDG_CACHE_HOME: join(home, '.cache'),
      // The signing tools are found through these.
      PATH: process.env.PATH ?? '',
      ...(process.env.JAVA_HOME === undefined ? {} : { JAVA_HOME: process.env.JAVA_HOME }),
      ...options.env,
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    fetch: globalThis.fetch,
    stdoutIsTerminal: options.terminal ?? false,
    readStdin: () => Promise.reject(new Error('no stdin')),
    readSecret: () => Promise.reject(new Error('no prompt')),
  }
  const code = await runCli(['credentials', ...args], ctx)
  return { code, out, err, all: [...out, ...err].join('\n') }
}

const fixture = (name: string) => join(root, '..', name)
const importAsc = (p8 = fixture('AuthKey.p8')) =>
  torq(['import-asc-key', '--key-id', KEY_ID, '--issuer-id', ISSUER, '--p8', p8])
const importPlay = () => torq(['import-play-key', '--json-key', fixture('play.json')])
const mode = (path: string) => statSync(path).mode & 0o777

function expectNoSecret(text: string) {
  for (const pem of [ecPem, rsaPem]) {
    expect(text).not.toContain(body(pem))
    expect(text).not.toContain(pem.trim())
  }
  expect(text).not.toContain('BEGIN PRIVATE KEY')
  expect(text).not.toContain('\\nMIG')
}

describe('import', () => {
  test('import-asc-key stores the key under .torq/store/ios, 0600 in 0700, and ignores .torq/', async () => {
    const run = await importAsc()
    expect(run.code).toBe(0)
    const file = join(root, '.torq/store/ios/asc-upload.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ keyId: KEY_ID, issuerId: ISSUER })
    expect(mode(file)).toBe(0o600)
    expect(mode(join(root, '.torq/store/ios'))).toBe(0o700)
    expect(mode(join(root, '.torq/store'))).toBe(0o700)
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toContain('.torq/')
    expectNoSecret(run.all)
  })

  test('import-asc-key refuses what is not a P-256 key, and bad ids', async () => {
    writeFileSync(fixture('rsa.p8'), rsaPem)
    writeFileSync(fixture('junk.p8'), 'not a key')
    const rsa = await importAsc(fixture('rsa.p8'))
    expect(rsa.code).toBe(1)
    expect(rsa.err.join('\n')).toContain('not a P-256 private key')
    expect((await importAsc(fixture('junk.p8'))).err.join('\n')).toContain('not a private key')
    expect((await importAsc(fixture('missing.p8'))).err.join('\n')).toContain('cannot read the file')
    const badId = await torq(['import-asc-key', '--key-id', 'x', '--issuer-id', ISSUER, '--p8', fixture('AuthKey.p8')])
    expect(badId.err.join('\n')).toContain('--key-id')
    expect(existsSync(join(root, '.torq'))).toBe(false)
    expectNoSecret(rsa.all)
  })

  test('import-play-key stores the service account under .torq/store/android', async () => {
    const run = await importPlay()
    expect(run.code).toBe(0)
    const file = join(root, '.torq/store/android/play.json')
    expect(JSON.parse(readFileSync(file, 'utf8')).client_email).toBe(account.client_email)
    expect(mode(file)).toBe(0o600)
    expect(run.all).toContain(account.client_email)
    expectNoSecret(run.all)
  })

  test('import-play-key checks the fields', async () => {
    for (const [name, value, message] of [
      ['wrong-type', { ...account, type: 'authorized_user' }, '"service_account"'],
      ['no-email', { ...account, client_email: undefined }, 'client_email'],
      ['no-key', { ...account, private_key: undefined }, 'private_key'],
      ['bad-key', { ...account, private_key: 'nope' }, 'not a private key'],
      ['ec-key', { ...account, private_key: ecPem }, 'not an RSA key'],
    ] as const) {
      writeFileSync(fixture(`${name}.json`), JSON.stringify(value))
      const run = await torq(['import-play-key', '--json-key', fixture(`${name}.json`)])
      expect(run.code).toBe(1)
      expect(run.err.join('\n')).toContain(message)
      expectNoSecret(run.all)
    }
    writeFileSync(fixture('broken.json'), '{ "private_key": "' + body(rsaPem))
    const broken = await torq(['import-play-key', '--json-key', fixture('broken.json')])
    expect(broken.err.join('\n')).toContain('not valid JSON')
    expectNoSecret(broken.all)
  })
})

describe('list', () => {
  test('shows ids, emails and fingerprints, and no secret, in text and --json', async () => {
    await importAsc()
    await importPlay()
    const text = await torq(['list'])
    expect(text.code).toBe(0)
    expect(text.all).toContain(KEY_ID)
    expect(text.all).toContain(account.client_email)
    expectNoSecret(text.all)

    const json = await torq(['list', '--json'])
    const parsed = JSON.parse(json.out[0] as string) as { items: Record<string, unknown>[]; warnings: string[] }
    expect(parsed.items).toHaveLength(2)
    expect(parsed.items[0]).toMatchObject({ platform: 'ios', kind: 'asc-key', keyId: KEY_ID, issuerId: ISSUER })
    expect(parsed.items[1]).toMatchObject({
      platform: 'android',
      kind: 'play-key',
      keyId: account.private_key_id,
      clientEmail: account.client_email,
    })
    for (const item of parsed.items) expect(item.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.warnings).toEqual([])
    expectNoSecret(json.all)
  })

  test('says so when nothing is stored', async () => {
    const run = await torq(['list'])
    expect(run.code).toBe(0)
    expect(run.out[0]).toContain('No credentials are stored')
  })

  test('warns when the project is inside iCloud Drive or Dropbox', async () => {
    for (const folder of ['Library/Mobile Documents/com~apple~CloudDocs', 'Dropbox']) {
      const synced = join(work, `synced-${counter++}`, folder, 'app')
      mkdirSync(synced, { recursive: true })
      writeFileSync(join(synced, 'app.json'), '{}')
      root = synced
      const json = await torq(['list', '--json'])
      expect((JSON.parse(json.out[0] as string) as { warnings: string[] }).warnings[0]).toMatch(/iCloud Drive|Dropbox/)
      expect((await torq(['list'])).err.join('\n')).toContain('warning')
    }
  })

  test('refuses a file that other users can read, and says how to fix it', async () => {
    await importAsc()
    const file = join(root, '.torq/store/ios/asc-upload.json')
    chmodSync(file, 0o644)
    const run = await torq(['list'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('chmod 600')
    expect(run.err.join('\n')).toContain('asc-upload.json')
    chmodSync(file, 0o640)
    expect((await torq(['list'])).code).toBe(1)
    chmodSync(file, 0o600)
    expect((await torq(['list'])).code).toBe(0)
  })
})

describe('export', () => {
  test('writes a value that readStore reads back, and list reads from the variable alone', async () => {
    await importAsc()
    await importPlay()
    const asc = await torq(['export', '--ci', 'ios'])
    const play = await torq(['export', '--ci', 'android'])
    expect(asc.code).toBe(0)
    expect(asc.out).toHaveLength(1)
    expect(asc.out[0]).toMatch(/^[A-Za-z0-9+/=]+$/)
    expectNoSecret(asc.all)
    expectNoSecret(play.all)

    const env = { TORQ_STORE_IOS: asc.out[0] as string, TORQ_STORE_ANDROID: play.out[0] as string }
    const store = await readStore(join(work, 'nowhere'), 'ios', env)
    expect(store.source).toBe('variable')
    expect(JSON.parse(store.files.get('asc-upload.json')?.toString() as string)).toMatchObject({ keyId: KEY_ID })

    // A project with no .torq/ takes the credentials from the variables.
    rmSync(join(root, '.torq'), { recursive: true })
    const listed = await torq(['list', '--json'], { env })
    const items = (JSON.parse(listed.out[0] as string) as { items: { source: string; keyId: string }[] }).items
    expect(items.map((item) => item.source)).toEqual(['variable', 'variable'])
    expect(items[0]?.keyId).toBe(KEY_ID)
    expectNoSecret(listed.all)
  })

  test('a variable wins over the folder', async () => {
    await importAsc()
    const exported = (await torq(['export', '--ci', 'ios'])).out[0] as string
    writeFileSync(join(root, '.torq/store/ios/asc-upload.json'), '{}', { mode: 0o600 })
    expect((await readStore(root, 'ios', { TORQ_STORE_IOS: exported })).source).toBe('variable')
    expect((await readStore(root, 'ios', {})).source).toBe('folder')
  })

  test('refuses a terminal, a missing platform, an empty store and a bad variable', async () => {
    await importAsc()
    const terminal = await torq(['export', '--ci', 'ios'], { terminal: true })
    expect(terminal.code).toBe(1)
    expect(terminal.out).toEqual([])
    expect(terminal.err.join('\n')).toContain('terminal')
    expectNoSecret(terminal.all)
    expect((await torq(['export'])).err.join('\n')).toContain('--ci')
    expect((await torq(['export', '--ci', 'android'])).err.join('\n')).toContain('no android credentials')
    await expect(readStore(root, 'ios', { TORQ_STORE_IOS: 'not-a-store' })).rejects.toThrow('not a store value')
  })

  test('refuses a value over 48 KB', async () => {
    await writeStore(root, 'ios', { 'distribution.p12': randomBytes(60 * 1024) })
    const run = await torq(['export', '--ci', 'ios'])
    expect(run.code).toBe(1)
    expect(run.out).toEqual([])
    expect(run.err.join('\n')).toContain('over GitHub')
  })
})

describe('remove', () => {
  test('deletes one item', async () => {
    await importAsc()
    await importPlay()
    expect((await torq(['remove', 'asc-key'])).code).toBe(0)
    expect(existsSync(join(root, '.torq/store/ios/asc-upload.json'))).toBe(false)
    expect(existsSync(join(root, '.torq/store/android/play.json'))).toBe(true)
    expect((await torq(['remove', 'asc-key'])).err.join('\n')).toContain('no asc-key is stored')
    expect((await torq(['remove', 'nope'])).err.join('\n')).toContain('unknown kind')
  })
})

describe('the GitHub Actions masks', () => {
  test('go to standard error once per value and line, and no other line has a secret', async () => {
    await importAsc()
    const run = await torq(['list', '--json'], { env: { GITHUB_ACTIONS: 'true' } })
    expect(run.out.some((line) => line.startsWith('::add-mask::'))).toBe(false)
    expect(() => JSON.parse(run.out.join('\n'))).not.toThrow()
    const masks = run.err.filter((line) => line.startsWith('::add-mask::'))
    expect(masks.length).toBeGreaterThan(1)
    expect(new Set(masks).size).toBe(masks.length)
    expect(masks).toContain(`::add-mask::${body(ecPem)}`)
    expect(masks.every((line) => !line.includes('\n'))).toBe(true)
    expectNoSecret(run.out.join('\n'))
    expectNoSecret(run.err.filter((line) => !line.startsWith('::add-mask::')).join('\n'))
  })

  test('export prints the value alone, with no mask line before it', async () => {
    await importAsc()
    const run = await torq(['export', '--ci', 'ios'], { env: { GITHUB_ACTIONS: 'true' } })
    expect(run.out).toHaveLength(1)
    expect(run.out[0]).toMatch(/^[A-Za-z0-9+/=]+$/)
  })
})

describe('sessions', () => {
  const env = () => ({ HOME: home, TMPDIR: tmp, XDG_CACHE_HOME: join(home, '.cache') })

  test('open makes a 0700 folder and a record; close removes both', async () => {
    const session = await openSession(env())
    expect(mode(session.dir)).toBe(0o700)
    expect(session.dir.startsWith(tmp)).toBe(true)
    expect(existsSync(session.record)).toBe(true)
    expect(session.record.startsWith(sessionsDir(env()))).toBe(true)
    expect(JSON.parse(readFileSync(session.record, 'utf8'))).toMatchObject({ pid: process.pid, dir: session.dir })
    await closeSession(session)
    expect(existsSync(session.dir)).toBe(false)
    expect(existsSync(session.record)).toBe(false)
    await closeSession(session)
  })

  test('recovery removes what a dead process left, and nothing a live one owns', async () => {
    const crashed = await openSession(env())
    const live = await openSession(env())
    const stranger = join(tmp, 'not-a-torq-folder')
    mkdirSync(stranger)
    writeFileSync(join(crashed.dir, 'secret.txt'), 'x')
    const dead = Bun.spawnSync(['true']).pid
    const rewrite = (record: string, pid: number, dir: string) => {
      const value = JSON.parse(readFileSync(record, 'utf8'))
      writeFileSync(record, JSON.stringify({ ...value, pid, dir }))
    }
    rewrite(crashed.record, dead, crashed.dir)
    rewrite(live.record, process.ppid, live.dir)
    const trap = join(sessionsDir(env()), 'trap.json')
    writeFileSync(trap, JSON.stringify({ id: 'trap', pid: dead, startedAt: 1, dir: stranger }))

    expect((await recoverSessions(env())).sort()).toEqual([crashed.id, 'trap'].sort())
    expect(existsSync(crashed.dir)).toBe(false)
    expect(existsSync(crashed.record)).toBe(false)
    expect(existsSync(live.dir)).toBe(true)
    expect(existsSync(live.record)).toBe(true)
    expect(existsSync(stranger)).toBe(true)
    expect(existsSync(trap)).toBe(false)
    await closeSession(live)
  })

  test('a credentials command recovers a crashed run', async () => {
    const crashed = await openSession(env())
    const value = JSON.parse(readFileSync(crashed.record, 'utf8'))
    writeFileSync(crashed.record, JSON.stringify({ ...value, pid: Bun.spawnSync(['true']).pid }))
    const run = await torq(['list'])
    expect(run.code).toBe(0)
    expect(existsSync(crashed.dir)).toBe(false)
    expect(run.err.join('\n')).toContain('removed 1 temporary folder')
  })

  test('materialise writes a variable into the session folder, and close deletes it', async () => {
    await importAsc()
    const value = (await torq(['export', '--ci', 'ios'])).out[0] as string
    const store = await readStore(join(work, 'nowhere'), 'ios', { TORQ_STORE_IOS: value })
    const session = await openSession(env())
    const dir = await materialise(store, session)
    expect(dir.startsWith(session.dir)).toBe(true)
    expect(mode(join(dir, 'asc-upload.json'))).toBe(0o600)
    expect(mode(dir)).toBe(0o700)
    expect(JSON.parse(readFileSync(join(dir, 'asc-upload.json'), 'utf8')).keyId).toBe(KEY_ID)
    await closeSession(session)
    expect(existsSync(dir)).toBe(false)

    const folder = await readStore(root, 'ios', {})
    expect(await materialise(folder, await openSession(env()))).toBe(join(root, '.torq/store/ios'))
  })
})

// Signing credentials. The fixtures are made with the real tools, and the tests skip when a tool is missing.

const works = (argv: string[]): boolean => {
  try {
    return Bun.spawnSync(argv, { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
  } catch {
    return false
  }
}
const haveOpenssl = works(['openssl', 'version'])
const haveKeytool = works(['keytool', '-help'])
if (!haveOpenssl) console.warn('SKIPPED the .p12 and profile tests: openssl is not installed')
if (!haveKeytool) console.warn('SKIPPED the keystore tests: keytool is not installed (no JDK)')

const TEAM = 'ABCDE12345'
const P12_PASSWORD = 'p12-secret-pw'
const STORE_PASSWORD = 'store-secret-pw'
const KEY_PASSWORD = 'key-secret-pw-2'
const PASSWORDS = [P12_PASSWORD, STORE_PASSWORD, KEY_PASSWORD]

function expectNoPassword(text: string) {
  for (const password of PASSWORDS) expect(text).not.toContain(password)
}

function run(argv: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync(argv, { env: { PATH: process.env.PATH ?? '', ...env }, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`${argv[0]} failed: ${result.stderr.toString()}`)
}

/** A self-signed distribution identity, exported to a .p12, in `dir`. */
function makeIdentity(dir: string, name: string, options: { team?: string; days?: number; password?: string } = {}) {
  const team = options.team ?? TEAM
  const key = join(dir, `${name}.key.pem`)
  const pem = join(dir, `${name}.cert.pem`)
  const p12 = join(dir, `${name}.p12`)
  run([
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
    String(options.days ?? 365),
    '-subj',
    `/CN=Apple Distribution: Test Ltd (${team})/OU=${team}/O=Test Ltd`,
  ])
  run(['openssl', 'pkcs12', '-export', '-inkey', key, '-in', pem, '-out', p12, '-passout', 'env:PW'], {
    PW: options.password ?? P12_PASSWORD,
  })
  return { p12, der: new X509Certificate(readFileSync(pem)).raw }
}

/** A profile as Apple ships it, cut down: bytes around the property list, which is all the reader looks for. */
function makeProfile(
  dir: string,
  bundleId: string,
  der: Buffer,
  options: { team?: string; expires?: Date; devices?: boolean } = {},
) {
  const team = options.team ?? TEAM
  const expires = options.expires ?? new Date(Date.now() + 200 * 86_400_000)
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Name</key><string>Torq ${bundleId}</string>
<key>UUID</key><string>0F0F0F0F-1111-2222-3333-444444444444</string>
<key>TeamIdentifier</key><array><string>${team}</string></array>
<key>ExpirationDate</key><date>${expires.toISOString().replace(/\.\d+Z$/, 'Z')}</date>
<key>DeveloperCertificates</key><array><data>${der.toString('base64')}</data></array>
${options.devices === true ? '<key>ProvisionedDevices</key><array><string>00008030-0000</string></array>' : ''}
<key>Entitlements</key><dict>
<key>application-identifier</key><string>${team}.${bundleId}</string>
<key>get-task-allow</key><false/>
</dict></dict></plist>`
  const path = join(dir, `${bundleId}.mobileprovision`)
  writeFileSync(
    path,
    Buffer.concat([
      Buffer.from([0x30, 0x82, 0x0a, 0x00, 0x06, 0x09]),
      Buffer.from(xml),
      Buffer.from([0xa0, 0x82, 0x01]),
    ]),
  )
  return path
}

function makeKeystore(path: string, options: { type?: 'JKS' | 'PKCS12'; keyPassword?: string; days?: number } = {}) {
  const type = options.type ?? 'JKS'
  run(
    [
      'keytool',
      '-genkeypair',
      '-keystore',
      path,
      '-storetype',
      type,
      '-alias',
      'upload',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      String(options.days ?? 9000),
      '-dname',
      'CN=Upload, O=Test',
      '-storepass:env',
      'SP',
      '-keypass:env',
      'KP',
    ],
    { SP: STORE_PASSWORD, KP: type === 'PKCS12' ? STORE_PASSWORD : (options.keyPassword ?? KEY_PASSWORD) },
  )
  return path
}

const items = (run: Run) => JSON.parse(run.out[0] as string) as { items: Record<string, unknown>[]; warnings: string[] }

describe.skipIf(!haveOpenssl)('import-ios', () => {
  const importIos = (p12: string, profiles: string[], env: Record<string, string> = { P12PW: P12_PASSWORD }) =>
    torq(['import-ios', '--p12', p12, '--password-env', 'P12PW', ...profiles.flatMap((file) => ['--profile', file])], {
      env,
    })

  test('stores the .p12, its facts and each profile, and prints no password', async () => {
    const id = makeIdentity(dirname(root), 'id')
    const app = makeProfile(dirname(root), 'com.example.app', id.der)
    const ext = makeProfile(dirname(root), 'com.example.app.share', id.der)
    const result = await importIos(id.p12, [app, ext])
    expect(result.code).toBe(0)
    const dir = join(root, '.torq/store/ios')
    expect(readFileSync(join(dir, 'distribution.p12')).equals(readFileSync(id.p12))).toBe(true)
    const facts = JSON.parse(readFileSync(join(dir, 'distribution.json'), 'utf8'))
    expect(facts).toMatchObject({ password: P12_PASSWORD, team: TEAM })
    expect(facts.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(facts.serial).toMatch(/^[0-9A-F]+$/)
    for (const file of [
      'distribution.p12',
      'distribution.json',
      'profiles/com.example.app.mobileprovision',
      'profiles/com.example.app.share.mobileprovision',
    ])
      expect(mode(join(dir, file))).toBe(0o600)
    expect(result.all).toContain('com.example.app.share')
    expectNoPassword(result.all)
  })

  test('list and --json show the facts and no password', async () => {
    const id = makeIdentity(dirname(root), 'id')
    await importIos(id.p12, [makeProfile(dirname(root), 'com.example.app', id.der)])
    const text = await torq(['list'])
    expect(text.all).toContain(`team ${TEAM}`)
    expect(text.all).toContain('com.example.app')
    expect(text.all).toContain('app-store')
    expectNoPassword(text.all)
    const json = await torq(['list', '--json'])
    const [dist, profile] = items(json).items
    expect(dist).toMatchObject({ kind: 'ios-distribution', team: TEAM })
    expect(dist?.subject).toContain('Apple Distribution: Test Ltd')
    expect(dist?.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(profile).toMatchObject({
      kind: 'ios-profile',
      bundleId: 'com.example.app',
      team: TEAM,
      profileType: 'app-store',
    })
    expect(items(json).warnings).toEqual([])
    expectNoPassword(json.all)
  })

  test('refuses a profile that does not trust the certificate, or belongs to another team, and stores nothing', async () => {
    const id = makeIdentity(dirname(root), 'id')
    const other = makeIdentity(dirname(root), 'other')
    const stranger = makeIdentity(dirname(root), 'stranger', { team: 'ZZZZZ99999' })
    const untrusted = await importIos(id.p12, [makeProfile(dirname(root), 'com.example.app', other.der)])
    expect(untrusted.code).toBe(1)
    expect(untrusted.err.join('\n')).toContain('does not trust the certificate')
    const team = await importIos(id.p12, [
      makeProfile(dirname(root), 'com.example.two', stranger.der, { team: 'ZZZZZ99999' }),
    ])
    expect(team.err.join('\n')).toContain('belongs to team ZZZZZ99999')
    expect(existsSync(join(root, '.torq/store/ios'))).toBe(false)
    expectNoPassword(untrusted.all + team.all)
  })

  test('refuses an expired profile and an expired certificate', async () => {
    const id = makeIdentity(dirname(root), 'id')
    const old = makeProfile(dirname(root), 'com.example.app', id.der, { expires: new Date(Date.now() - 86_400_000) })
    expect((await importIos(id.p12, [old])).err.join('\n')).toContain('expired on')
    const fine = makeProfile(dirname(root), 'com.example.fine', id.der)
    setSystemTime(new Date(Date.now() + 3 * 365 * 86_400_000))
    try {
      expect((await importIos(id.p12, [fine])).err.join('\n')).toContain('the certificate in the .p12 file expired on')
    } finally {
      setSystemTime()
    }
    expect(existsSync(join(root, '.torq/store/ios'))).toBe(false)
  })

  test('refuses a wrong password, a missing variable and a password given as the value', async () => {
    const id = makeIdentity(dirname(root), 'id')
    const profile = makeProfile(dirname(root), 'com.example.app', id.der)
    const wrong = await importIos(id.p12, [profile], { P12PW: 'not-the-password' })
    expect(wrong.err.join('\n')).toContain('password does not open the .p12')
    expect((await importIos(id.p12, [profile], {})).err.join('\n')).toContain('is not set')
    const value = await torq(['import-ios', '--p12', id.p12, '--password-env', 'my pass!', '--profile', profile])
    expect(value.err.join('\n')).toContain('not a password')
    expect(value.all).not.toContain('my pass!')
    const none = await torq(['import-ios', '--p12', id.p12, '--password-env', 'P12PW'], {
      env: { P12PW: P12_PASSWORD },
    })
    expect(none.err.join('\n')).toContain('--profile is required')
  })

  test('list warns about a certificate that expires within 30 days', async () => {
    const id = makeIdentity(dirname(root), 'id', { days: 10 })
    await importIos(id.p12, [makeProfile(dirname(root), 'com.example.app', id.der)])
    const json = await torq(['list', '--json'])
    expect(items(json).warnings.join('\n')).toMatch(/ios-distribution .* expires on .* day\(s\)/)
    expect((await torq(['list'])).err.join('\n')).toContain('torq: warning: the ios-distribution')
  })

  test('remove deletes the profile, then the distribution certificate', async () => {
    const id = makeIdentity(dirname(root), 'id')
    await importIos(id.p12, [makeProfile(dirname(root), 'com.example.app', id.der)])
    expect((await torq(['remove', 'ios-profile', 'com.example.app'])).code).toBe(0)
    expect(existsSync(join(root, '.torq/store/ios/profiles/com.example.app.mobileprovision'))).toBe(false)
    expect((await torq(['remove', 'ios-profile', 'com.example.app'])).code).toBe(1)
    expect((await torq(['remove', 'ios-distribution'])).code).toBe(0)
    expect(existsSync(join(root, '.torq/store/ios/distribution.p12'))).toBe(false)
    expect(existsSync(join(root, '.torq/store/ios/distribution.json'))).toBe(false)
  })

  test('export and read-back from TORQ_STORE_IOS gives the same .p12 bytes', async () => {
    const id = makeIdentity(dirname(root), 'id')
    await importIos(id.p12, [makeProfile(dirname(root), 'com.example.app', id.der)])
    const exported = await torq(['export', '--ci', 'ios'])
    expectNoPassword(exported.err.join('\n'))
    const value = exported.out[0] as string
    const store = await readStore(join(work, 'nowhere'), 'ios', { TORQ_STORE_IOS: value })
    expect(store.files.get('distribution.p12')?.equals(readFileSync(id.p12))).toBe(true)
    expect([...store.files.keys()]).toContain('profiles/com.example.app.mobileprovision')
    const listed = await torq(['list', '--json'], { env: { TORQ_STORE_IOS: value } })
    expect(items(listed).items.map((item) => item.kind)).toEqual(['ios-distribution', 'ios-profile'])
  })
})

describe.skipIf(!haveKeytool)('import-android', () => {
  const args = (file: string, extra: string[] = []) => [
    'import-android',
    '--keystore',
    file,
    '--alias',
    'upload',
    '--store-password-env',
    'SP',
    ...extra,
  ]
  const env = { SP: STORE_PASSWORD, KP: KEY_PASSWORD }

  test('stores the keystore with its alias, passwords and SHA-256, and prints no password', async () => {
    const file = makeKeystore(join(dirname(root), 'upload.jks'))
    const result = await torq(args(file, ['--key-password-env', 'KP']), { env })
    expect(result.code).toBe(0)
    const dir = join(root, '.torq/store/android')
    expect(readFileSync(join(dir, 'upload.jks')).equals(readFileSync(file))).toBe(true)
    const upload = JSON.parse(readFileSync(join(dir, 'upload.json'), 'utf8'))
    expect(upload).toMatchObject({ alias: 'upload', storePassword: STORE_PASSWORD, keyPassword: KEY_PASSWORD })
    expect(upload.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(mode(join(dir, 'upload.jks'))).toBe(0o600)
    expect(mode(join(dir, 'upload.json'))).toBe(0o600)
    expectNoPassword(result.all)

    const text = await torq(['list'])
    expect(text.all).toContain('alias upload')
    expectNoPassword(text.all)
    const json = await torq(['list', '--json'])
    expect(items(json).items[0]).toMatchObject({
      kind: 'android-keystore',
      alias: 'upload',
      fingerprint: upload.sha256,
    })
    expectNoPassword(json.all)
    expect((await torq(['remove', 'android-keystore'])).code).toBe(0)
    expect(existsSync(join(dir, 'upload.jks'))).toBe(false)
  })

  test('a PKCS12 keystore needs only the store password', async () => {
    const file = makeKeystore(join(dirname(root), 'upload.p12.jks'), { type: 'PKCS12' })
    const result = await torq(args(file), { env })
    expect(result.code).toBe(0)
    expect(JSON.parse(readFileSync(join(root, '.torq/store/android/upload.json'), 'utf8')).keyPassword).toBe(
      STORE_PASSWORD,
    )
  })

  test('refuses a wrong store password, a wrong key password and an unknown alias', async () => {
    const file = makeKeystore(join(dirname(root), 'upload.jks'))
    const store = await torq(args(file, ['--key-password-env', 'KP']), {
      env: { SP: 'wrong-store-pw', KP: KEY_PASSWORD },
    })
    expect(store.err.join('\n')).toContain('keytool could not open the keystore')
    const key = await torq(args(file, ['--key-password-env', 'KP']), {
      env: { SP: STORE_PASSWORD, KP: 'wrong-key-pw' },
    })
    expect(key.err.join('\n')).toContain('key password does not open the key')
    const alias = await torq(
      [
        'import-android',
        '--keystore',
        file,
        '--alias',
        'nope',
        '--store-password-env',
        'SP',
        '--key-password-env',
        'KP',
      ],
      { env },
    )
    expect(alias.err.join('\n')).toContain('has no alias "nope"')
    expect(existsSync(join(root, '.torq/store/android'))).toBe(false)
    expectNoPassword(store.all + key.all + alias.all)
  })
})

describe.skipIf(!haveOpenssl || !haveKeytool)('import-eas', () => {
  const eas = (value: unknown) => {
    writeFileSync(join(dirname(root), 'credentials.json'), JSON.stringify(value))
    return torq(['import-eas', '--file', join(dirname(root), 'credentials.json')])
  }

  test('imports a single-target file, ios and android, with paths relative to the file', async () => {
    const id = makeIdentity(dirname(root), 'id')
    makeProfile(dirname(root), 'com.example.app', id.der)
    makeKeystore(join(dirname(root), 'upload.jks'))
    const result = await eas({
      ios: {
        provisioningProfilePath: 'com.example.app.mobileprovision',
        distributionCertificate: { path: 'id.p12', password: P12_PASSWORD },
      },
      android: {
        keystore: {
          keystorePath: 'upload.jks',
          keystorePassword: STORE_PASSWORD,
          keyAlias: 'upload',
          keyPassword: KEY_PASSWORD,
        },
      },
    })
    expect(result.code).toBe(0)
    expect(existsSync(join(root, '.torq/store/ios/profiles/com.example.app.mobileprovision'))).toBe(true)
    expect(existsSync(join(root, '.torq/store/android/upload.jks'))).toBe(true)
    expectNoPassword(result.all)
  })

  test('imports a multi-target file keyed by Xcode target, and takes the path as an argument', async () => {
    const id = makeIdentity(dirname(root), 'id')
    makeProfile(dirname(root), 'com.example.app', id.der)
    makeProfile(dirname(root), 'com.example.app.share', id.der)
    const certificate = { path: 'id.p12', password: P12_PASSWORD }
    writeFileSync(
      join(dirname(root), 'credentials.json'),
      JSON.stringify({
        ios: {
          App: { provisioningProfilePath: 'com.example.app.mobileprovision', distributionCertificate: certificate },
          ShareExtension: {
            provisioningProfilePath: 'com.example.app.share.mobileprovision',
            distributionCertificate: certificate,
          },
        },
      }),
    )
    const result = await torq(['import-eas', join(dirname(root), 'credentials.json')])
    expect(result.code).toBe(0)
    const listed = await torq(['list', '--json'])
    expect(items(listed).items.map((item) => item.bundleId ?? item.kind)).toEqual([
      'ios-distribution',
      'com.example.app',
      'com.example.app.share',
    ])
    expectNoPassword(result.all + listed.all)
  })

  test('refuses targets with different certificates, and a bad file, and imports nothing', async () => {
    const id = makeIdentity(dirname(root), 'id')
    const other = makeIdentity(dirname(root), 'other')
    makeProfile(dirname(root), 'com.example.app', id.der)
    makeProfile(dirname(root), 'com.example.two', other.der)
    const split = await eas({
      ios: {
        App: {
          provisioningProfilePath: 'com.example.app.mobileprovision',
          distributionCertificate: { path: 'id.p12', password: P12_PASSWORD },
        },
        Two: {
          provisioningProfilePath: 'com.example.two.mobileprovision',
          distributionCertificate: { path: 'other.p12', password: P12_PASSWORD },
        },
      },
    })
    expect(split.err.join('\n')).toContain('different certificates')
    const wrong = await eas({
      ios: {
        provisioningProfilePath: 'com.example.app.mobileprovision',
        distributionCertificate: { path: 'id.p12', password: 'wrong-p12-pw' },
      },
      android: { keystore: { keystorePath: 'missing.jks', keystorePassword: STORE_PASSWORD, keyAlias: 'upload' } },
    })
    expect(wrong.err.join('\n')).toContain('password does not open the .p12')
    expect((await eas({})).err.join('\n')).toContain('neither "ios" nor "android"')
    expect(existsSync(join(root, '.torq'))).toBe(false)
    expectNoPassword(split.all + wrong.all)
  })
})

describe('the tools', () => {
  const result = { code: 0, stdout: '', stderr: '' }

  test.skipIf(!haveOpenssl)(
    'openssl is retried with -legacy only when it says an algorithm is unsupported, with a minimal environment',
    async () => {
      const calls: { argv: string[]; env: Record<string, string> }[] = []
      const run: Runner = async (argv, env) => {
        calls.push({ argv, env })
        return argv.includes('-legacy')
          ? { ...result, stdout: PEM_OF_THIS_RUN }
          : { code: 1, stdout: '', stderr: 'error:0308010C:digital envelope routines::unsupported' }
      }
      const certificate = await readP12(
        '/x.p12',
        'pw-for-fake',
        { PATH: '/bin', SECRET_TOKEN: 'abc', JAVA_HOME: '/jdk' },
        run,
      )
      expect(certificate.facts.team).toBe('FAKETEAM01')
      expect(calls).toHaveLength(2)
      for (const call of calls) {
        expect(call.argv.join(' ')).not.toContain('pw-for-fake')
        expect(call.env).toEqual({ PATH: '/bin', JAVA_HOME: '/jdk', TORQ_P12_PASSWORD: 'pw-for-fake' })
      }
      const wrong: Runner = async () => ({ code: 1, stdout: '', stderr: 'Mac verify error: invalid password?' })
      await expect(readP12('/x.p12', 'pw-for-fake', {}, wrong)).rejects.toThrow('password does not open')
    },
  )

  test.skipIf(!haveOpenssl)('keytool gets the passwords in its environment and never on its command line', async () => {
    const calls: { argv: string[]; env: Record<string, string> }[] = []
    const run: Runner = async (argv, env) => {
      calls.push({ argv, env })
      return {
        ...result,
        stdout:
          argv[1] === '-exportcert'
            ? PEM_OF_THIS_RUN
            : `Entry type: PrivateKeyEntry\n\t SHA256: ${'AB:'.repeat(31)}AB\n`,
      }
    }
    const facts = await readKeystore(
      '/x.jks',
      'upload',
      'store-pw-fake',
      'key-pw-fake',
      { PATH: '/bin', HOME: '/h' },
      run,
    )
    expect(facts.sha256).toBe('ab'.repeat(32))
    expect(facts.expires).toBe(new Date(new X509Certificate(PEM_OF_THIS_RUN).validTo).toISOString())
    expect(calls.map((call) => call.argv[1])).toEqual(['-list', '-exportcert', '-certreq'])
    for (const call of calls) {
      expect(call.argv.join(' ')).not.toMatch(/store-pw-fake|key-pw-fake/)
      expect(call.env).toEqual({
        PATH: '/bin',
        TORQ_KEYSTORE_PASSWORD: 'store-pw-fake',
        TORQ_KEY_PASSWORD: 'key-pw-fake',
      })
    }
  })
})

/** A certificate for the fake openssl, made once by the real one when there is one. */
const PEM_OF_THIS_RUN = (() => {
  if (!haveOpenssl) return ''
  const dir = mkdtempSync(join(work, 'fake-'))
  run([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(dir, 'k'),
    '-out',
    join(dir, 'c'),
    '-days',
    '30',
    '-subj',
    '/CN=Fake/OU=FAKETEAM01',
  ])
  return readFileSync(join(dir, 'c'), 'utf8')
})()
