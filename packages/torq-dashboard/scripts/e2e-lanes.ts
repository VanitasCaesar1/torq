/**
 * Runs one CI machine's share of the browser tests in several lanes at once (the `console-e2e` job in ci.yml):
 *
 *   bun scripts/e2e-lanes.ts --machine 2/6 --lanes 3 [Playwright's own arguments]
 *
 * A lane is a Playwright run of its own, with one worker, its own screens server, database and ports, so tests share no
 * more than they do across machines. Most of a test is waiting, so one lane leaves a machine idle. The lanes of all
 * machines are the shards of one run (`--shard`), dealt out in turn: neighbouring shards hold tests of the same kind,
 * and this way no machine gets all the slow ones.
 *
 * Some tests must act inside a time the console sets: a second press within 600 ms, a tap within 400. Beside two other
 * lanes a browser command can take longer than that. Their files (`TIMED`) run afterwards, in one lane with the machine
 * to itself.
 *
 * It builds the server and the console once, for every lane. Each lane's results go to `test-results/lane-<shard>`,
 * and those of the last one to `test-results/lane-timed`.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

/** Matches the files whose tests race a real clock. A pattern for `--grep`, which sees `<project> <file> <title>`. */
export const TIMED = String.raw`\b(actions|behaviour|sim)\.spec\.ts`

/** The shards (from 1) that machine `machine` of `machines` runs in `lanes` lanes. */
export function shardsOf(machine: number, machines: number, lanes: number): number[] {
  return Array.from({ length: lanes }, (_, lane) => machine + lane * machines)
}

/** What one lane has to itself, under a `name` no other lane of the run has. The ports are 10 apart, clear of the defaults in playwright.config.ts. */
export function laneEnvironment(name: string, lane: number): Record<string, string> {
  return {
    TORQ_KIT_PORT: String(5280 + lane * 10),
    TORQ_SCREENS_PORT: String(5380 + lane * 10),
    TORQ_SIM_PORT: String(5480 + lane * 10),
    TORQ_SCREENS_WORK: join(tmpdir(), `torq-screens-${name}`),
    TORQ_VITE_CACHE: join(tmpdir(), `torq-vite-${name}`),
    PLAYWRIGHT_TRANSFORM_CACHE_DIR: join(tmpdir(), `torq-transform-${name}`),
    WRANGLER_REGISTRY_PATH: join(tmpdir(), `torq-registry-${name}`),
    TORQ_SCREENS_NO_BUILD: '1',
    PLAYWRIGHT_HTML_OUTPUT_DIR: `playwright-report/lane-${name}`,
  }
}

if (import.meta.main) {
  const at = process.argv.indexOf('--')
  const { values } = parseArgs({
    args: process.argv.slice(2, at < 0 ? undefined : at),
    options: { machine: { type: 'string' }, lanes: { type: 'string', default: '3' } },
  })
  const [machine = 0, machines = 0] = (values.machine ?? '').split('/').map(Number)
  const lanes = Number(values.lanes)
  if (!(machine >= 1 && machine <= machines && lanes >= 1)) throw new Error('--machine <n>/<of> and --lanes <n> needed')
  const passed = at < 0 ? [] : process.argv.slice(at + 1)
  const root = join(import.meta.dir, '..')

  const build = Bun.spawnSync(['bun', 'run', 'build'], {
    cwd: join(root, '../torq-server'),
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1)

  const run = async (name: string, lane: number, tests: string[]): Promise<number> => {
    const args = [...tests, `--output=test-results/lane-${name}`, ...passed]
    const proc = Bun.spawn(['bunx', 'playwright', 'test', ...args], {
      cwd: root,
      env: { ...process.env, ...laneEnvironment(name, lane) },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const print = async (stream: ReadableStream<Uint8Array<ArrayBuffer>>) => {
      const decoder = new TextDecoder()
      let rest = ''
      const reader = stream.getReader()
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        const lines = (rest + decoder.decode(read.value, { stream: true })).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) console.log(`[${name}] ${line}`)
      }
      if (rest !== '') console.log(`[${name}] ${rest}`)
    }
    await Promise.all([print(proc.stdout), print(proc.stderr)])
    return proc.exited
  }
  const shards = shardsOf(machine, machines, lanes)
  const codes = await Promise.all(
    shards.map((shard, lane) =>
      run(String(shard), lane, [`--grep-invert=${TIMED}`, `--shard=${shard}/${machines * lanes}`]),
    ),
  )
  // There are few timed files, so a machine can have none of them.
  codes.push(await run('timed', 0, [`--grep=${TIMED}`, `--shard=${machine}/${machines}`, '--pass-with-no-tests']))
  // Every lane runs to its end, so one failure hides no other.
  codes.forEach((code, lane) => console.log(`lane ${shards[lane] ?? 'timed'}: exit ${code}`))
  if (codes.some((code) => code !== 0)) process.exit(1)
}
