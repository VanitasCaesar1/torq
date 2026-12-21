// Preloaded by `bun test` (bunfig.toml). The folders tests make under the system temp folder, and the ones the
// programs they start make there, go in one folder for the run, which is removed when the run ends, so a test that
// does not remove its own leaves nothing behind.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'bun:test'

const folder = mkdtempSync(join(tmpdir(), 'torq-test-run-'))
process.env.TMPDIR = folder
// A preload's `afterAll` runs after the last test file.
afterAll(() => rmSync(folder, { recursive: true, force: true }))
