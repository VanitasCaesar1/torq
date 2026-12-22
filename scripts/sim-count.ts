/**
 * Counts what `.github/workflows/sim-repeat.yml` found, against Goal 2 of docs/designs/simulators.md.
 *
 *   bun scripts/sim-count.ts <folder with the jobs' results> --good <checks of a good update> --bad <the others>
 *
 * It fails when a good update was called bad more than once, came out other than `healthy` too often (3 in 50, 5 in
 * 200), when a bad update did not get its result, or when checks are missing: a job that died must not look like a pass.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Glob } from 'bun'

interface Row {
  id: string
  got: string
  /** Whether the result and the exit code were the expected ones. */
  right: boolean
  seconds: number
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { good: { type: 'string' }, bad: { type: 'string', default: '0' } },
})
const [folder] = positionals
const wanted = { good: Number(values.good), bad: Number(values.bad) }
if (folder === undefined || !(wanted.good > 0) || !(wanted.bad >= 0))
  throw new Error('usage: bun scripts/sim-count.ts <folder> --good <n> [--bad <n>]')

const rows: Row[] = []
for await (const file of new Glob('**/results.json').scan(folder))
  rows.push(...(JSON.parse(await readFile(join(folder, file), 'utf8')) as Row[]))

const counts = new Map<string, number>()
for (const row of rows) {
  const key = `| ${row.id} | ${row.right ? 'yes' : '**no**'} | ${row.got.split('\n')[0]} |`
  counts.set(key, (counts.get(key) ?? 0) + 1)
}
const good = rows.filter((row) => row.id === 'G1')
const bad = rows.filter((row) => row.id !== 'G1')
const healthy = good.filter((row) => row.right).length
const calledBad = good.filter((row) => row.got.startsWith('rolled_back')).length
const mayMiss = wanted.good >= 200 ? 5 : 3
const faults = [
  good.length < wanted.good && `only ${good.length} of ${wanted.good} checks of the good update finished`,
  bad.length < wanted.bad && `only ${bad.length} of ${wanted.bad} checks of bad updates finished`,
  calledBad > 1 && `${calledBad} checks called the good update bad (at most 1 may)`,
  good.length - healthy > mayMiss && `${good.length - healthy} good updates were not healthy (at most ${mayMiss} may)`,
  bad.some((row) => !row.right) && `${bad.filter((row) => !row.right).length} bad updates did not get their result`,
].filter((fault) => fault !== false)

const seconds = good.map((row) => row.seconds).sort((a, b) => a - b)
const summary = [
  `Good updates: ${healthy} of ${good.length} healthy, ${calledBad} called bad.`,
  seconds.length > 0 && `A check took ${seconds[seconds.length >> 1]} s in the middle and ${seconds.at(-1)} s at most.`,
  '',
  '| Case | As expected | Result | Checks |',
  '|---|---|---|---|',
  ...[...counts].sort().map(([key, count]) => `${key} ${count} |`),
  '',
  ...(faults.length === 0 ? ['Within the goal.'] : faults.map((fault) => `- ${fault}`)),
]
  .filter((line) => line !== false)
  .join('\n')
console.log(summary)
if (process.env.GITHUB_STEP_SUMMARY) await Bun.write(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
if (faults.length > 0) process.exit(1)
