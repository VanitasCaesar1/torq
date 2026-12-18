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

/**
 * Sets `vars` in `process.env` for the length of `fn`, then puts back each name as it was: its old value, or unset when
 * it had none. A value of `undefined` unsets the name for the length of `fn`. `readConfig(process.env, …)` inside `fn`
 * sees them, and no other test does.
 */
export function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const before = new Map(Object.keys(vars).map((name) => [name, process.env[name]]))
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    return fn()
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}
