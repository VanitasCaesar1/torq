// Imported by `preload.ts`, which both `bun test` runs preload (bunfig.toml and bunfig.target.toml). The folders tests
// make under the system temp folder, and the ones the programs they start make there, go in one folder for the run,
// which is removed when the run ends, so a test that does not remove its own leaves nothing behind. Under `--isolate`
// the preload runs once per file, so each file gets its own folder, removed after that file.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'bun:test'

const folder = mkdtempSync(join(tmpdir(), 'torq-test-run-'))
process.env.TMPDIR = folder
// A preload's `afterAll` runs after the last test file, or under `--isolate` after each file.
afterAll(() => rmSync(folder, { recursive: true, force: true }))
