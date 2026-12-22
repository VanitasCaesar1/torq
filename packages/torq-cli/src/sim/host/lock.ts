// One process at a time changes a file that several commands and the keeper of a tunnel share (tunnel.ts).
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { CliError } from '../../errors'

export interface LockDeps {
  /** This process. */
  pid: number
  /** When the process started. Null when it is gone. */
  processStart: (pid: number) => Promise<string | null>
  sleep: (ms: number) => Promise<void>
}

const POLL_MS = 50
/** About 5 seconds, and more on a busy machine. What is done under a lock takes a few hundredths of one. */
const TRIES = 100
let count = 0

/** Whether the holder that a lock names still runs. A pid may be another process's by now, so its start counts too. */
async function runs(text: string, deps: LockDeps): Promise<boolean> {
  try {
    const { pid, start } = JSON.parse(text) as { pid: number; start: string }
    return Number.isInteger(pid) && pid > 1 && (await deps.processStart(pid)) === start
  } catch {
    return false
  }
}

/**
 * Takes the lock and returns what gives it back. The lock of a process that is gone is taken away, but only by who
 * holds a second lock for that, and has read the first again: of two that saw the same dead holder, the slower one
 * would otherwise take away the lock of the faster.
 */
async function take(file: string, deps: LockDeps): Promise<() => Promise<void>> {
  const next = `${file}.${deps.pid}.${++count}`
  await writeFile(next, JSON.stringify({ pid: deps.pid, start: (await deps.processStart(deps.pid)) ?? '', count }), {
    mode: 0o600,
  })
  const held = () => readFile(file, 'utf8').catch(() => null)
  try {
    for (let tries = 0; tries < TRIES; tries++) {
      try {
        // A link takes nobody's place, and what it names is whole.
        await link(next, file)
        return () => rm(file, { force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const holder = await held()
      if (holder === null) continue
      if (await runs(holder, deps)) {
        await deps.sleep(POLL_MS)
        continue
      }
      const give = await take(`${file}.gone`, deps)
      try {
        if ((await held()) === holder) await rm(file, { force: true })
      } finally {
        await give()
      }
    }
  } finally {
    await rm(next, { force: true })
  }
  throw new CliError('another torq command is busy with the same tunnel. Run this again')
}

/** Runs `run` while no other process holds the lock. */
export async function withLock<T>(file: string, deps: LockDeps, run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const give = await take(file, deps)
  try {
    return await run()
  } finally {
    await give()
  }
}
