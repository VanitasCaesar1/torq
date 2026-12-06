import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'bun:test'

export const MIGRATIONS = new URL('../migrations', import.meta.url).pathname
export const ASSETS = new URL('../test/assets', import.meta.url).pathname

const folders: string[] = []
const cleanups: (() => unknown)[] = []

/** A new empty folder, removed after the test. */
export function tempDir(): string {
  const folder = mkdtempSync(join(tmpdir(), 'torq-bun-'))
  folders.push(folder)
  return folder
}

/** Runs `fn` after the current test, whether it passed or not. */
export function cleanup(fn: () => unknown): void {
  cleanups.push(fn)
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})
