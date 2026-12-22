// The settings of the sim that a check changes, and how it puts them back (docs/designs/simulators.md, "On a sim that is
// not Torq's"). On a borrowed sim the old values are on the disk before anything changes, so the next check can undo a
// killed one.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Adb, SettingName } from './adb'

interface Saved {
  v: 1
  applicationId: string
  settings: Partial<Record<SettingName, string | null>>
}

export class SimSettings {
  private readonly saved: Partial<Record<SettingName, string | null>> = {}

  /** `file` is where the old values go, or null for a sim that ends with the check. */
  constructor(
    private readonly adb: Adb,
    private readonly applicationId: string,
    private readonly file: string | null,
  ) {}

  /** Changes one and remembers what it was. */
  async set(name: SettingName, value: string): Promise<void> {
    if (!(name in this.saved)) {
      this.saved[name] = await this.adb.setting(name)
      await this.write()
    }
    await this.adb.setSetting(name, value)
  }

  /** Puts these back, or all of them. */
  async putBack(names = Object.keys(this.saved) as SettingName[]): Promise<void> {
    // Last changed first: turning the screen back comes before letting it turn by itself. One that fails does not stop
    // the others, and stays in the file for the next check.
    const failed: unknown[] = []
    for (const name of [...names].reverse()) {
      if (!(name in this.saved)) continue
      try {
        await this.adb.setSetting(name, this.saved[name] ?? null)
        delete this.saved[name]
      } catch (error) {
        failed.push(error)
      }
    }
    await this.write()
    if (failed.length > 0) throw failed[0]
  }

  private async write(): Promise<void> {
    if (this.file === null) return
    if (Object.keys(this.saved).length === 0) return rm(this.file, { force: true })
    await mkdir(dirname(this.file), { recursive: true })
    const saved: Saved = { v: 1, applicationId: this.applicationId, settings: this.saved }
    await writeFile(this.file, JSON.stringify(saved))
  }
}

/** Puts back what a killed check left changed. The app may be the person's own again by now, so it stays. */
export async function undoKilledCheck(adb: Adb, file: string): Promise<void> {
  const text = await readFile(file, 'utf8').catch(() => null)
  if (text === null) return
  let saved: Saved | null = null
  try {
    saved = JSON.parse(text) as Saved
  } catch {
    // Killed while it wrote this, so before it changed anything.
  }
  for (const [name, value] of Object.entries(saved?.settings ?? {}).reverse())
    await adb.setSetting(name as SettingName, value)
  await rm(file, { force: true })
}
