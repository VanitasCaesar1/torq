// Session records (docs/designs/ship.md, D11). A run that makes temporary files writes a record first, so the next run
// can remove what a crash left. This holds the temporary folder; the keychain and changed project files come with the
// builds that need them.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'

type Env = Record<string, string | undefined>

/** Every temporary folder a session makes starts like this, and recovery deletes nothing else. */
const FOLDER_PREFIX = 'torq-session-'

export interface Session {
  id: string
  /** The temporary folder: mode 0700, for this run only. */
  dir: string
  /** The record that names it. */
  record: string
}

interface SessionRecord {
  id: string
  pid: number
  startedAt: number
  dir: string
}

/** The per-user folder for records: `~/Library/Caches/torq/sessions` on macOS, `$XDG_CACHE_HOME/torq/sessions` elsewhere. */
export function sessionsDir(env: Env, platform: string = process.platform): string {
  const home = env.HOME || homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'torq', 'sessions')
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'torq', 'sessions')
}

/** Makes the temporary folder and writes the record that names it. */
export async function openSession(env: Env): Promise<Session> {
  const records = sessionsDir(env)
  await mkdir(records, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(env.TMPDIR || tmpdir(), FOLDER_PREFIX))
  const id = basename(dir).slice(FOLDER_PREFIX.length)
  const record = join(records, `${id}.json`)
  const body: SessionRecord = { id, pid: process.pid, startedAt: Date.now(), dir }
  await writeFile(record, JSON.stringify(body), { mode: 0o600 })
  return { id, dir, record }
}

/** Removes the temporary folder and the record. Safe to call twice. */
export async function closeSession(session: Session): Promise<void> {
  await rm(session.dir, { recursive: true, force: true })
  await rm(session.record, { force: true })
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function parseRecord(text: string): SessionRecord | null {
  try {
    const value = JSON.parse(text) as Partial<SessionRecord>
    if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0) return null
    if (typeof value.id !== 'string' || typeof value.dir !== 'string') return null
    return { id: value.id, pid: value.pid, startedAt: Number(value.startedAt) || 0, dir: value.dir }
  } catch {
    return null
  }
}

/** Removes what sessions left when their process died. Returns the ids it recovered. Live sessions are left alone. */
export async function recoverSessions(env: Env): Promise<string[]> {
  const records = sessionsDir(env)
  let names: string[]
  try {
    names = await readdir(records)
  } catch {
    return []
  }
  const recovered: string[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const path = join(records, name)
    const record = parseRecord(await readFile(path, 'utf8').catch(() => ''))
    if (record === null || record.pid === process.pid || alive(record.pid)) continue
    // Only a folder this code made: an absolute path whose last part has Torq's prefix.
    if (isAbsolute(record.dir) && basename(record.dir).startsWith(FOLDER_PREFIX))
      await rm(record.dir, { recursive: true, force: true })
    await rm(path, { force: true })
    recovered.push(record.id)
  }
  return recovered
}
