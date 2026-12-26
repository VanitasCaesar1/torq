/**
 * The server the screen tests read: the built console Worker and device Worker on one local origin, with the fixture in
 * its database (tests/fixtures/seed.ts). Playwright starts it as a `webServer` (`bun tests/screens-server.ts`) and
 * stops it afterwards. It needs the server's build, which it makes first unless TORQ_SCREENS_NO_BUILD is set
 * (tests/sim-gate.ts reads it too, for the live page).
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedSql } from './fixtures/seed'

process.env.TORQ_E2E_WORK ??= join(tmpdir(), 'torq-screens')
const { mkdir } = await import('node:fs/promises')
const { LOGS, REPO, WORK } = await import('../../../e2e/lib/paths')
const { startServer } = await import('../../../e2e/lib/server')
const { must } = await import('../../../e2e/lib/util')

await mkdir(LOGS, { recursive: true })
if (!process.env.TORQ_SCREENS_NO_BUILD) {
  await must(['bun', 'run', 'build'], { cwd: join(REPO, 'packages/torq-server'), log: join(LOGS, 'build-server.log') })
}
const sql = join(WORK, 'seed.sql')
await Bun.write(sql, seedSql())

const port = Number(process.env.TORQ_SCREENS_PORT ?? 5373)
const server = await startServer({ dev: true, port, seedSql: sql })
console.log(`screens server on ${server.url}`)
const stop = () => {
  void server.stop()
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
await new Promise(() => {})
