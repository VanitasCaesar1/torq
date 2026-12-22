// One check at a time on a sim that is not Torq's: two would close and replace each other's app, and a good update would
// look dead.
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CliError } from '../errors'
import { alive } from '../ship/session'

type Env = Record<string, string | undefined>

/** Where Torq keeps what is about this machine's sims and not about one project. */
export const simDir = (env: Env): string => join(env.HOME || homedir(), '.torq', 'sim')
/** Per sim that is not Torq's: who uses it, and the settings to put back. */
export const borrowedDir = (env: Env): string => join(simDir(env), 'borrowed')

/** Takes the sim for this process, or says who has it. Call the answer to give it back. */
export async function lockSim(dir: string, serial: string): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, `${encodeURIComponent(serial)}.lock`)
  const mine = `${file}.${process.pid}`
  await writeFile(mine, String(process.pid), { mode: 0o600 })
  try {
    for (;;) {
      try {
        // A hard link fails when the name is taken, which makes it the claim.
        await link(mine, file)
        return () => rm(file, { force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const owner = Number(await readFile(file, 'utf8').catch(() => 'gone'))
      if (owner > 1 && alive(owner))
        throw new CliError(`another check (process ${owner}) is using ${serial}. Wait for it, or use another sim`)
      await rm(file, { force: true })
    }
  } finally {
    await rm(mine, { force: true })
  }
}
