// Session records (docs/designs/ship.md, D11). A run that makes temporary files writes a record first, so the next run
// can remove what a crash left. The record names the temporary folder and, for an iOS build, the keychain, the profile
// files it installed and the tracked project files it changed with their original contents. Ending a session, or
// recovering a dead one, undoes each.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { CliError } from '../errors'
import { spawnRunner, type Runner } from './certs'
import { childEnv } from './env'
import { removeKeychain } from './keychain'

type Env = Record<string, string | undefined>

/** Every temporary folder a session makes starts like this, and recovery deletes nothing else. */
const FOLDER_PREFIX = 'torq-session-'

/** A tracked file a build changed. `original` is its content before, in base64. */
export interface TrackedFile {
  path: string
  original: string
}

interface SessionRecord {
  id: string
  pid: number
  startedAt: number
  dir: string
  /** An iOS build: at most one live session of this kind per user, because the keychain search list is per user. */
  ios: boolean
  /** The keychain this session made. */
  keychain: string | null
  /** Profile files this session created, and only those. */
  profiles: string[]
  files: TrackedFile[]
}

export interface Session extends SessionRecord {
  /** The record that names the folder. */
  record: string
}

/** What undoing a session runs and where it runs it: `security` for the keychain. */
export interface UndoTools {
  security: Runner
  env: Env
}

/** The per-user folder for records: `~/Library/Caches/torq/sessions` on macOS, `$XDG_CACHE_HOME/torq/sessions` elsewhere. */
export function sessionsDir(env: Env, platform: string = process.platform): string {
  const home = env.HOME || homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'torq', 'sessions')
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'torq', 'sessions')
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function save(session: Session): Promise<void> {
  const { record, ...body } = session
  await writeFile(record, JSON.stringify(body), { mode: 0o600 })
}

/** The records in the folder, with the file each came from. */
async function readRecords(env: Env): Promise<{ path: string; record: SessionRecord | null }[]> {
  const records = sessionsDir(env)
  const names = await readdir(records).catch(() => [] as string[])
  const found = []
  for (const name of names.filter((item) => item.endsWith('.json'))) {
    const path = join(records, name)
    found.push({ path, record: parseRecord(await readFile(path, 'utf8').catch(() => '')) })
  }
  return found
}

/**
 * Makes the temporary folder and writes the record that names it. An iOS session is refused while another live iOS
 * session of this user exists (D11). It checks after writing its own record, so two builds that start together cannot
 * both go on: at worst both are refused.
 */
export async function openSession(env: Env, options: { ios?: boolean } = {}): Promise<Session> {
  const records = sessionsDir(env)
  await mkdir(records, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(env.TMPDIR || tmpdir(), FOLDER_PREFIX))
  const id = basename(dir).slice(FOLDER_PREFIX.length)
  const session: Session = {
    id,
    pid: process.pid,
    startedAt: Date.now(),
    dir,
    ios: options.ios === true,
    keychain: null,
    profiles: [],
    files: [],
    record: join(records, `${id}.json`),
  }
  await save(session)
  if (session.ios) {
    const other = (await readRecords(env)).find(
      ({ record }) => record !== null && record.ios && record.id !== id && alive(record.pid),
    )
    if (other !== undefined) {
      await closeSession(session)
      throw new CliError(
        `another iOS build of this user is running (process ${other.record?.pid}). The keychain search list is shared by every build, so one runs at a time. Wait for it to finish`,
      )
    }
  }
  return session
}

/** Writes the keychain's path into the record before it is made, so a crash in between still finds it. */
export async function recordKeychain(session: Session, path: string): Promise<void> {
  session.keychain = path
  await save(session)
}

/** Records a profile file this session created. */
export async function recordProfile(session: Session, path: string): Promise<void> {
  session.profiles.push(path)
  await save(session)
}

/** Records a tracked file's content before the build changes it. Writes it only the first time. */
export async function recordFile(session: Session, path: string, original: Buffer): Promise<void> {
  if (session.files.some((file) => file.path === path)) return
  session.files.push({ path, original: original.toString('base64') })
  await save(session)
}

/**
 * Puts back every tracked file, removes the profile files this session created and the keychain it made. Each step
 * runs even when an earlier one failed. What succeeded leaves the lists, so a second call retries only what failed;
 * the first failure is thrown at the end.
 */
export async function undoChanges(
  session: Pick<SessionRecord, 'keychain' | 'profiles' | 'files'>,
  tools: UndoTools,
): Promise<void> {
  const failures: unknown[] = []
  const step = async (action: () => Promise<unknown>): Promise<boolean> => {
    try {
      await action()
      return true
    } catch (error) {
      failures.push(error)
      return false
    }
  }
  // A record is a file in a user folder, so it may name only what Torq makes: project and Info files, profiles, its keychain.
  const own = (path: string, pattern: RegExp): boolean => isAbsolute(path) && pattern.test(basename(path))
  const files: TrackedFile[] = []
  for (const file of session.files) {
    if (!own(file.path, /\.(pbxproj|plist)$/)) continue
    const done = await step(async () => {
      try {
        await writeFile(file.path, Buffer.from(file.original, 'base64'))
      } catch (error) {
        // A folder that is gone has nothing to restore.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    })
    if (!done) files.push(file)
  }
  session.files = files
  const profiles: string[] = []
  for (const path of session.profiles)
    if (own(path, /\.mobileprovision$/) && !(await step(() => rm(path, { force: true })))) profiles.push(path)
  session.profiles = profiles
  const keychain = session.keychain
  if (keychain !== null) {
    const done =
      !own(keychain, /^torq\.keychain-db$/) || (await step(() => removeKeychain(keychain, tools.security, tools.env)))
    if (done) session.keychain = null
  }
  if (failures.length > 0) throw failures[0]
}

function defaultTools(env: Env = process.env): UndoTools {
  return { security: spawnRunner, env }
}

/** Undoes the changes and saves the record, but keeps the temporary folder, which the build may still read. */
export async function releaseChanges(session: Session, tools: UndoTools = defaultTools()): Promise<void> {
  try {
    await undoChanges(session, tools)
  } finally {
    await save(session).catch(() => {})
  }
}

/**
 * Undoes the changes, then removes the temporary folder and the record. Safe to call twice. When something could not be
 * undone, the folder goes but the record stays with what is left, so the next run's recovery tries again.
 */
export async function closeSession(session: Session, tools: UndoTools = defaultTools()): Promise<void> {
  let failure: unknown = null
  try {
    await undoChanges(session, tools)
  } catch (error) {
    failure = error
  }
  await rm(session.dir, { recursive: true, force: true })
  if (failure === null) await rm(session.record, { force: true })
  else {
    await save(session).catch(() => {})
    throw failure
  }
}

function parseRecord(text: string): SessionRecord | null {
  try {
    const value = JSON.parse(text) as Partial<SessionRecord>
    if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0) return null
    if (typeof value.id !== 'string' || typeof value.dir !== 'string') return null
    const strings = (items: unknown): string[] =>
      Array.isArray(items) ? items.filter((item): item is string => typeof item === 'string') : []
    const files = Array.isArray(value.files)
      ? value.files.filter(
          (file): file is TrackedFile =>
            typeof file === 'object' &&
            file !== null &&
            typeof (file as TrackedFile).path === 'string' &&
            typeof (file as TrackedFile).original === 'string',
        )
      : []
    return {
      id: value.id,
      pid: value.pid,
      startedAt: Number(value.startedAt) || 0,
      dir: value.dir,
      ios: value.ios === true,
      keychain: typeof value.keychain === 'string' ? value.keychain : null,
      profiles: strings(value.profiles),
      files,
    }
  } catch {
    return null
  }
}

/** Removes what sessions left when their process died. Returns the ids it recovered. Live sessions are left alone. */
export async function recoverSessions(env: Env, security: Runner = spawnRunner): Promise<string[]> {
  const recovered: string[] = []
  for (const { path, record } of await readRecords(env)) {
    if (record === null || record.pid === process.pid || alive(record.pid)) continue
    // Files first, then the profiles Torq created, then its keychain from the search list as it is now.
    // A session that could not be undone keeps its record, so the next run tries again.
    if (
      !(await undoChanges(record, { security, env: childEnv(env) }).then(
        () => true,
        () => false,
      ))
    )
      continue
    // Only a folder this code made: an absolute path whose last part has Torq's prefix.
    if (isAbsolute(record.dir) && basename(record.dir).startsWith(FOLDER_PREFIX))
      await rm(record.dir, { recursive: true, force: true })
    await rm(path, { force: true })
    recovered.push(record.id)
  }
  return recovered
}
