import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCREENS_WORK } from '../work'
import { resetSql } from './seed'

const wrangler = fileURLToPath(new URL('../../../torq-server/node_modules/.bin/wrangler', import.meta.url))
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' }

/** Runs SQL against the running screens server's local database (the same D1 both Workers read). */
export function sql(statements: string): void {
  const work = join(SCREENS_WORK, 'server')
  const file = join(work, 'test.sql')
  writeFileSync(file, `${statements}\n`)
  execFileSync(
    wrangler,
    ['d1', 'execute', 'DB', '--local', '--persist-to', join(work, 'state'), '-c', 'device.jsonc', '--file', file],
    { cwd: work, encoding: 'utf8', stdio: 'pipe', env },
  )
}

/** Puts every release and the audit log back as the fixture made them: a test that changes things calls this first. */
export function resetDb(extra = ''): void {
  sql(`${resetSql()}\n${extra}`)
}
