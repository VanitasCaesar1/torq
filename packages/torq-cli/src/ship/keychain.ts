// The temporary keychain and the installed profiles of an iOS build (docs/designs/ship.md, D9 and D11). Adapted from
// ShipDeck's `src/core/credentials/ios.ts` (`installSigning`; see PROVENANCE.md). Every `security` call goes through a
// `Runner`, so a test can fake it. Torq never touches the login keychain: it makes its own file in the session's folder,
// adds it to the user's search list, and on closing takes only that one entry out of the list as the list is then.
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CliError } from '../errors'
import type { Runner } from './certs'
import { childEnv } from './env'
import { recordKeychain, recordProfile, type Session } from './session'

type Env = Record<string, string | undefined>

export const KEYCHAIN_FILE = 'torq.keychain-db'
const UUID = /^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/
/** Xcode 16 moved the profile folder; older Xcode reads the first. */
const PROFILE_FOLDERS = [
  ['Library', 'MobileDevice', 'Provisioning Profiles'],
  ['Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles'],
]

export interface Keychain {
  path: string
  /** Random, for this session only. */
  password: string
}

/** A path as `security list-keychains` prints it and as Torq made it: macOS shows `/private/var` for `/var`. */
const normal = (path: string): string => path.replace(/^\/private(?=\/)/, '')

/** Runs `security <command> <args>` and returns its output. A failure names the command and never an argument. */
async function plain(run: Runner, env: Env, command: string, args: string[], secrets: string[] = []): Promise<string> {
  return check(await run(['security', command, ...args], childEnv(env)), command, secrets)
}

function check(result: { code: number; stdout: string; stderr: string }, command: string, secrets: string[]): string {
  if (result.code === 0) return result.stdout
  let detail = result.stderr.trim().split('\n')[0]?.slice(0, 200) ?? ''
  for (const secret of secrets) if (secret !== '') detail = detail.replaceAll(secret, '***')
  throw new CliError(`security ${command} failed (exit ${result.code})${detail === '' ? '' : `: ${detail}`}`)
}

/**
 * Runs one `security` command given on standard input (`security -i`), so a password is never in the process list.
 * Each argument is written in double quotes with JSON's escapes, which `security` reads back. A control character
 * could end the line and start another command, so an argument with one is refused.
 */
async function interactive(run: Runner, env: Env, command: string, args: string[], secrets: string[]): Promise<void> {
  for (const argument of args)
    if (/[\u0000-\u001f\u007f]/.test(argument))
      throw new CliError(`security ${command}: a value holds a control character, which Torq cannot pass safely`)
  const line = `${command} ${args.map((argument) => JSON.stringify(argument)).join(' ')}\n`
  check(await run(['security', '-i'], childEnv(env), line), command, secrets)
}

/** The user's keychain search list, in order. */
async function searchList(run: Runner, env: Env): Promise<string[]> {
  const out = await plain(run, env, 'list-keychains', ['-d', 'user'])
  return out.split('\n').flatMap((line) => {
    const quoted = /^\s*"(.*)"\s*$/.exec(line)
    return quoted?.[1] ? [quoted[1]] : []
  })
}

/**
 * Makes `<session dir>/torq.keychain-db`, imports the `.p12` into it, and puts it first in the user's search list.
 *
 * Passwords: the keychain's is random, per session, and protects only this temporary file; the `.p12`'s comes from the
 * store. `security import` has no password file option (only `-P <password>`), and `create-keychain -p` needs the
 * password too, so both run as `security -i` with the command on standard input: neither password is ever an argument
 * or in the process list. Both are registered, so nothing Torq prints shows them.
 */
export async function createKeychain(input: {
  session: Session
  /** The `.p12` file on disk. */
  p12: string
  p12Password: string
  security: Runner
  env: Env
  register: (value: string) => void
}): Promise<Keychain> {
  const { session, security, env } = input
  const password = randomBytes(24).toString('base64url')
  input.register(password)
  const path = join(session.dir, KEYCHAIN_FILE)
  const secrets = [password, input.p12Password]
  // The record names the keychain before it exists, so a crash between the steps still finds it.
  await recordKeychain(session, path)
  await interactive(security, env, 'create-keychain', ['-p', password, path], secrets)
  // No automatic lock on sleep, and a long enough timeout for an archive.
  await plain(security, env, 'set-keychain-settings', ['-lut', '3600', path])
  await interactive(security, env, 'unlock-keychain', ['-p', password, path], secrets)
  await interactive(
    security,
    env,
    'import',
    [
      input.p12,
      '-k',
      path,
      '-f',
      'pkcs12',
      '-P',
      input.p12Password,
      '-T',
      '/usr/bin/codesign',
      '-T',
      '/usr/bin/security',
    ],
    secrets,
  )
  // Lets `codesign` use the key without a prompt that nobody can answer.
  await interactive(
    security,
    env,
    'set-key-partition-list',
    ['-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, path],
    secrets,
  )
  const list = await searchList(security, env)
  await plain(security, env, 'list-keychains', [
    '-d',
    'user',
    '-s',
    path,
    ...list.filter((item) => normal(item) !== normal(path)),
  ])
  return { path, password }
}

/**
 * Takes Torq's keychain out of the user's search list as the list is now, keeping entries others added meanwhile, then
 * deletes the file. The login keychain is never named. Safe to call when the keychain is already gone.
 */
export async function removeKeychain(path: string, security: Runner, env: Env): Promise<void> {
  const list = await searchList(security, env)
  const remaining = list.filter((item) => normal(item) !== normal(path))
  // An empty list is never written: the user's own entries are not ours to guess.
  if (remaining.length !== list.length && remaining.length > 0)
    await plain(security, env, 'list-keychains', ['-d', 'user', '-s', ...remaining])
  if (existsSync(path)) await plain(security, env, 'delete-keychain', [path])
}

/**
 * Installs each profile as `<UUID>.mobileprovision` in both profile folders of the user. A file that is already there is
 * left alone, and only files this call creates are recorded in the session.
 */
export async function installProfiles(input: {
  session: Session
  env: Env
  profiles: { uuid: string; bytes: Buffer }[]
}): Promise<void> {
  const home = input.env.HOME || homedir()
  for (const folder of PROFILE_FOLDERS) {
    const dir = join(home, ...folder)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    for (const { uuid, bytes } of input.profiles) {
      if (!UUID.test(uuid)) throw new CliError('a provisioning profile has a UUID that is not a UUID')
      const target = join(dir, `${uuid}.mobileprovision`)
      try {
        await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      await recordProfile(input.session, target)
    }
  }
}
