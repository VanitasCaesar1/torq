// The keychain with the real `security` tool. It changes this user's keychain search list while it runs, so it runs only
// where nobody else is using the machine: the `rn-ios` CI job sets TORQ_KEYCHAIN_TEST=1. On a developer's Mac it skips.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnRunner } from '../src/ship/certs'
import { childEnv } from '../src/ship/env'
import { createKeychain } from '../src/ship/keychain'
import { closeSession, openSession, recoverSessions } from '../src/ship/session'

const enabled = process.env.TORQ_KEYCHAIN_TEST === '1'
const NAME = 'Torq Keychain Test Identity'
const PASSWORD = 'p12-test-password-31c7'

const env = (tmp: string) => ({ ...process.env, TMPDIR: tmp })
const normal = (path: string): string => path.replace(/^\/private(?=\/)/, '')

function sec(...args: string[]): string {
  const result = Bun.spawnSync(['security', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`security ${args[0]} failed: ${result.stderr.toString()}`)
  return result.stdout.toString()
}
const userList = (): string[] =>
  sec('list-keychains', '-d', 'user')
    .split('\n')
    .flatMap((line) => /^\s*"(.*)"\s*$/.exec(line)?.[1] ?? [])
const has = (list: string[], path: string): boolean => list.some((item) => normal(item) === normal(path))

describe.skipIf(!enabled)('the temporary keychain', () => {
  let tmp = ''
  let p12 = ''
  let original: string[] = []

  beforeAll(() => {
    original = userList()
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'torq-keychain-')))
    const key = join(tmp, 'key.pem')
    const cert = join(tmp, 'cert.pem')
    p12 = join(tmp, 'identity.p12')
    const run = (argv: string[]): { code: number; stderr: string } => {
      const result = Bun.spawnSync(argv, { env: { PATH: process.env.PATH ?? '', PW: PASSWORD }, stderr: 'pipe' })
      return { code: result.exitCode, stderr: result.stderr.toString() }
    }
    const made = run([
      'openssl',
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '2',
      '-subj',
      `/CN=${NAME}`,
      '-addext',
      'keyUsage=critical,digitalSignature',
      '-addext',
      'extendedKeyUsage=codeSigning',
    ])
    if (made.code !== 0) throw new Error(`openssl req failed: ${made.stderr}`)
    const exportArgs = ['openssl', 'pkcs12', '-export', '-inkey', key, '-in', cert, '-out', p12, '-passout', 'env:PW']
    // OpenSSL 3 needs -legacy for a file macOS reads; LibreSSL has no such flag.
    if (run([...exportArgs, '-legacy']).code !== 0) {
      const plain = run(exportArgs)
      if (plain.code !== 0) throw new Error(`openssl pkcs12 failed: ${plain.stderr}`)
    }
  })

  afterEach(() => {
    // Leave the user's list as it was, whatever a test did.
    sec('list-keychains', '-d', 'user', '-s', ...original)
  })

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  const make = async () => {
    const session = await openSession(env(tmp), { ios: true })
    const keychain = await createKeychain({
      session,
      p12,
      p12Password: PASSWORD,
      security: spawnRunner,
      env: env(tmp),
      register: () => {},
    })
    return { session, keychain }
  }

  test('imports the identity, lists the keychain first, and removes it all when closed', async () => {
    const { session, keychain } = await make()
    expect(existsSync(keychain.path)).toBe(true)
    const list = userList()
    expect(normal(list[0] as string)).toBe(normal(keychain.path))
    for (const path of original) expect(has(list, path)).toBe(true)
    expect(sec('find-identity', '-p', 'codesigning', keychain.path)).toContain(NAME)

    await closeSession(session, { security: spawnRunner, env: env(tmp) })
    expect(has(userList(), keychain.path)).toBe(false)
    expect(userList().map(normal)).toEqual(original.map(normal))
    expect(existsSync(keychain.path)).toBe(false)
    expect(existsSync(session.dir)).toBe(false)
    expect(existsSync(session.record)).toBe(false)
  })

  test('an entry added during the session is kept when the keychain is removed', async () => {
    const { session, keychain } = await make()
    const added = join(tmp, 'added.keychain-db')
    sec('create-keychain', '-p', 'x', added)
    sec('list-keychains', '-d', 'user', '-s', ...userList(), added)
    await closeSession(session, { security: spawnRunner, env: env(tmp) })
    const list = userList()
    expect(has(list, keychain.path)).toBe(false)
    expect(has(list, added)).toBe(true)
    for (const path of original) expect(has(list, path)).toBe(true)
    sec('delete-keychain', added)
  })

  test('a session left by a killed process is recovered by the next run', async () => {
    const source = join(import.meta.dir, '../src/ship')
    const script = `
      import { openSession } from '${source}/session'
      import { createKeychain } from '${source}/keychain'
      import { spawnRunner } from '${source}/certs'
      const env = JSON.parse(process.env.TORQ_TEST_ENV as string)
      const session = await openSession(env, { ios: true })
      await createKeychain({ session, p12: process.env.TORQ_TEST_P12 as string, p12Password: process.env.TORQ_TEST_PW as string, security: spawnRunner, env, register: () => {} })
      await Bun.write(Bun.stdout, session.id + '\\n')
      process.kill(process.pid, 'SIGKILL')
    `
    const child = Bun.spawnSync(['bun', '-e', script], {
      env: {
        ...childEnv(process.env),
        TORQ_TEST_ENV: JSON.stringify(env(tmp)),
        TORQ_TEST_P12: p12,
        TORQ_TEST_PW: PASSWORD,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const id = child.stdout.toString().trim()
    expect(id).not.toBe('')
    const left = userList().find((path) => path.endsWith('/torq.keychain-db'))
    expect(left).toBeDefined()
    expect(existsSync(left as string)).toBe(true)

    expect(await recoverSessions(env(tmp))).toContain(id)
    expect(userList().map(normal)).toEqual(original.map(normal))
    expect(existsSync(left as string)).toBe(false)
  })
})
