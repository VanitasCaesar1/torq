import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../src/cli'
import type { Context } from '../src/context'
import { closeSession, openSession, recoverSessions, sessionsDir } from '../src/ship/session'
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
    env: { TORQ_EXPERIMENTAL_SHIP: '1', HOME: home, TMPDIR: tmp, XDG_CACHE_HOME: join(home, '.cache'), ...options.env },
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
