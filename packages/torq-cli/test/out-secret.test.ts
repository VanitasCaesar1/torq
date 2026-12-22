// A token is printed unmasked by one function. This list is who may call it (docs/designs/sim-host.md, "Tokens").
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = join(import.meta.dir, '../src')
/** Where it is declared and made. */
const OWN = ['context.ts', 'cli.ts']
const CALLERS = ['commands/sim-agent.ts', 'commands/sim-host.ts']

test('only the commands on the list print a token', () => {
  const users = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !OWN.includes(file))
    .filter((file) => readFileSync(join(SRC, file), 'utf8').includes('outSecret'))
  expect(users.sort()).toEqual(CALLERS)
  // One call in each: `torq sim-host token` and `torq sim agent`.
  for (const caller of CALLERS) expect(readFileSync(join(SRC, caller), 'utf8').match(/\boutSecret\b/g)).toHaveLength(1)
})
