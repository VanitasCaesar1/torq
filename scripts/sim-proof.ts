/**
 * Proves `torq sim check` on a real emulator (docs/designs/simulators.md, "Verification Plan"): makes an app, packs and
 * installs the CLI as a user would, and checks that each update gets the result it should.
 *
 *   bun scripts/sim-proof.ts --framework react-native|nitro-ui [--work <dir>] [--cases <id[:n],...>] [--part <n>/<of>]
 *                            [--image plain] [--count]
 *
 * It needs what `torq sim doctor` asks for: x86_64 Linux with KVM. It accepts Google's Android SDK licence, so run it
 * only where that is yours to accept. `--cases G1:25,B2:5` runs those cases, that many times each; without it every case
 * runs once. The first check starts Torq's own emulator with `--keep`; the others use it with `--serial`.
 *
 * `--part 2/3` runs the second of three shares of the cases, which together run every case once: CI gives each its own
 * machine. The cases are dealt out in turn, so a new one needs no change to the workflow.
 *
 * `--count` ends well whatever the results are, for a caller that reads `results.json` (scripts/sim-count.ts).
 *
 * `--work` (default `<tmp>/torq-sim-proof-<framework>`) holds the app, `logs/`, and `results/` with a folder per check
 * and `results.json`. Each run makes the app anew.
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { realBuildDeps } from '../packages/torq-cli/src/bundle/build'
import { realRnBuildDeps } from '../packages/torq-cli/src/bundle/rn/build'
import { detectFramework, readTorqConfig } from '../packages/torq-cli/src/config'
import type { SimBuildInfo } from '../packages/torq-cli/src/sim/build'
import { makeSignedPackage } from '../packages/torq-cli/src/sim/package'
import type { SimResult } from '../packages/torq-cli/src/sim/types'
import { createProofApp, edit, type ProofCode, type ProofFramework } from './lib/proof-app'

interface Case {
  id: string
  what: string
  update: ProofCode
  /** What the sim build itself does. Another one than the last case's is built first. */
  build?: ProofCode
  want: string
  exitCode: number
  only?: ProofFramework
  /** Another app opens over this one while the update runs. */
  cover?: boolean
  /** The native code changes after the sim build is made. */
  nativeChange?: boolean
  /** More arguments for the check. */
  args?: string[]
  /** What the explanation must hold. */
  says?: string
  /** The explanation must end with the line of the app's own code that throws. */
  place?: boolean
}

const ok: ProofCode = { behavior: 'ok' }
const broken = (behavior: string): ProofCode => ({ behavior })
const RN = 'react-native'
const ADB = join(homedir(), '.torq/sim/sdk/platform-tools/adb')
const CASES: Case[] = [
  { id: 'G1', what: 'a good update', update: ok, want: 'healthy', exitCode: 0 },
  {
    id: 'B1',
    what: 'throws while loading',
    update: broken('throw-on-load'),
    want: 'rolled_back/js_error|rolled_back/not_marked',
    exitCode: 2,
  },
  {
    id: 'B2',
    what: 'throws on render',
    update: broken('throw-on-render'),
    want: 'rolled_back/js_error',
    exitCode: 2,
    says: 'proof: throw on render',
    place: true,
  },
  {
    id: 'B3',
    what: 'throws at 3 seconds',
    update: broken('throw-at-3s'),
    want: 'rolled_back/js_error',
    exitCode: 2,
    place: true,
  },
  {
    id: 'B7',
    what: 'throws an error class of its own after 1.5 seconds, each in its own file',
    update: broken('throw-late'),
    want: 'rolled_back/js_error',
    exitCode: 2,
    place: true,
  },
  {
    id: 'B4',
    what: 'aborts in native code',
    update: broken('abort-on-load'),
    want: 'rolled_back/not_marked',
    exitCode: 2,
    only: RN,
  },
  {
    id: 'O4',
    what: 'good, with every extra and a command that finds the sim as it was',
    update: ok,
    want: 'healthy',
    exitCode: 0,
    args: [
      '--also',
      'safety-net,looks,offline',
      '--then',
      `test "$(${ADB} shell settings get global airplane_mode_on)" = 0 && ${ADB} shell pm list packages -3 | grep package`,
    ],
  },
  { id: 'B5', what: 'hangs', update: broken('block-on-load'), want: 'rolled_back/not_marked', exitCode: 2 },
  {
    id: 'B6',
    what: 'needs a native class the build lacks',
    update: broken('missing-class'),
    want: 'refused/incompatible',
    exitCode: 2,
    only: 'nitro-ui',
  },
  {
    id: 'O1',
    what: 'its process is killed',
    update: broken('kill-on-load'),
    want: 'rolled_back/not_marked',
    exitCode: 2,
    only: RN,
  },
  // NitroUI's timers go on under another app, so there the update still passes its health window.
  { id: 'G5', what: 'good, under another app', update: ok, want: 'inconclusive/not_in_front', exitCode: 3, only: RN, cover: true }, // prettier-ignore
  { id: 'G5', what: 'good, under another app', update: ok, want: 'healthy', exitCode: 0, only: 'nitro-ui', cover: true }, // prettier-ignore
  {
    id: 'G2',
    what: 'good, in an app that waits for the check and asks for a permission',
    update: { ...ok, asks: true },
    build: { behavior: 'embedded', asks: true },
    want: 'healthy',
    exitCode: 0,
    only: RN,
  },
  {
    id: 'O3',
    what: 'the build crashes by itself',
    update: ok,
    build: broken('throw-on-load'),
    want: 'broken_before_update',
    exitCode: 4,
    only: RN,
  },
  {
    id: 'O3',
    what: 'the build and the update throw the same error',
    update: broken('throw-on-render'),
    build: broken('throw-on-render'),
    want: 'broken_before_update',
    exitCode: 4,
    only: 'nitro-ui',
  },
  {
    id: 'O2',
    what: 'the native code changed since the build',
    update: ok,
    want: 'needs_store_build',
    exitCode: 10,
    only: RN,
    nativeChange: true,
  },
]

const { values } = parseArgs({
  options: {
    framework: { type: 'string' },
    work: { type: 'string' },
    cases: { type: 'string' },
    part: { type: 'string', default: '1/1' },
    image: { type: 'string', default: 'plain' },
    count: { type: 'boolean', default: false },
  },
})
const FRAMEWORK = values.framework as ProofFramework
if (FRAMEWORK !== RN && FRAMEWORK !== 'nitro-ui') throw new Error('--framework must be react-native or nitro-ui')
const REPO = resolve(import.meta.dir, '..')
const WORK = resolve(values.work ?? join(tmpdir(), `torq-sim-proof-${FRAMEWORK}`))
const LOGS = join(WORK, 'logs')
const RESULTS = join(WORK, 'results')

const mine = CASES.filter((one) => one.only === undefined || one.only === FRAMEWORK)
const [part = 0, parts = 0] = (values.part as string).split('/').map(Number)
if (![part, parts].every(Number.isInteger) || part < 1 || part > parts)
  throw new Error('--part must be <n>/<of>, for example 2/3')
if (values.cases !== undefined && parts > 1) throw new Error('--part and --cases cannot be used together')
const plan = (values.cases?.split(',') ?? mine.map((one) => one.id))
  .map((entry) => {
    const [id, times = '1'] = entry.split(':')
    const found = mine.find((one) => one.id === id)
    if (found === undefined || !(Number(times) >= 1)) throw new Error(`--cases: "${entry}" is no case of ${FRAMEWORK}`)
    return { ...found, times: Number(times) }
  })
  .filter((_, at) => at % parts === part - 1)
if (plan.length === 0) throw new Error(`--part ${values.part} has no case of ${FRAMEWORK}`)

// The CLI refuses `--keep` in GitHub Actions, where a user would lose the emulator with the job. This script stops it.
const env: Record<string, string | undefined> = {
  ...process.env,
  TORQ_EXPERIMENTAL_SIM: '1',
  GITHUB_ACTIONS: undefined,
}
let step = 0

interface Ran {
  code: number
  out: string
  err: string
}

/** Runs a program to its end with its output in `logs/`. `onError` sees standard error as it comes. */
async function run(label: string, cmd: string[], cwd: string, onError?: (text: string) => void): Promise<Ran> {
  step += 1
  const started = Date.now()
  const proc = Bun.spawn(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  let err = ''
  const readErrors = async () => {
    const decoder = new TextDecoder()
    for await (const chunk of proc.stderr) {
      const text = decoder.decode(chunk, { stream: true })
      err += text
      onError?.(text)
    }
  }
  const [out] = await Promise.all([new Response(proc.stdout).text(), readErrors()])
  const code = await proc.exited
  const name = `${String(step).padStart(3, '0')}-${label.replace(/[^a-z0-9]+/gi, '-')}.log`
  await writeFile(join(LOGS, name), `$ ${cmd.join(' ')}\n${out}\n${err}\n[exit ${code}]\n`)
  console.log(`${label}: exit ${code}, ${Math.round((Date.now() - started) / 1000)} s`)
  return { code, out, err }
}

const sh = async (label: string, cmd: string[], options: { cwd?: string } = {}): Promise<string> => {
  const { code, out, err } = await run(label, cmd, options.cwd ?? WORK)
  if (code !== 0) throw new Error(`${label} failed (exit ${code})\n${(out + err).slice(-4000)}`)
  return out + err
}

await mkdir(LOGS, { recursive: true })
await rm(RESULTS, { recursive: true, force: true })
await mkdir(RESULTS, { recursive: true })

const packs = join(WORK, 'packs')
await rm(packs, { recursive: true, force: true })
await sh('pack the packages', ['bun', join(REPO, 'scripts/pack.ts'), '--out', packs], { cwd: REPO })
const packed = await readdir(packs)
const tarball = (name: string): string => {
  const file = packed.find((entry) => entry.startsWith(`${name}-`) && entry.endsWith('.tgz'))
  if (file === undefined) throw new Error(`no ${name} tarball in ${packs}`)
  return join(packs, file)
}
const app = await createProofApp({ framework: FRAMEWORK, work: WORK, sh, tarball })
const torq = (label: string, args: string[]) => sh(label, [app.torq, 'sim', ...args], { cwd: app.root })

await torq('torq sim setup', ['setup', '--accept-android-licenses', '--image', values.image as string])
console.log(await torq('torq sim doctor', ['doctor']))

const embedded: ProofCode = { behavior: 'embedded' }
/** The app the sim build holds, and the build. */
let built = ''
const buildDir = join(WORK, 'build')

async function simBuild(code: ProofCode): Promise<void> {
  if (built === JSON.stringify(code)) return
  await app.write(code)
  // A sim build is reused while the native code is the same, and only the JavaScript differs here.
  await rm(join(app.root, '.torq/sim/builds'), { recursive: true, force: true })
  await rm(buildDir, { recursive: true, force: true })
  await torq(`torq sim build, ${code.behavior}`, ['build', '--abi', 'x86_64', '--out', buildDir])
  built = JSON.stringify(code)
}

interface Row {
  id: string
  what: string
  want: string
  got: string
  /** The result and the exit code are the expected ones. */
  right: boolean
  /** `right`, and the evidence is complete too. */
  passed: boolean
  seconds: number
  timings: SimResult['timings'] | null
}
const rows: Row[] = []
let serial: string | null = null

/** What the check's folder lacks. The check itself never fails over it, so this is where it shows. */
async function missingEvidence(result: SimResult, out: string, one: Case): Promise<string[]> {
  if (result.result === undefined || result.sim === null) return []
  const missing: string[] = []
  const size = (name: string) => Bun.file(join(out, name)).size
  // A few seconds of video at the recorder's settings are more than this.
  if (!result.files.includes('video.mp4') || size('video.mp4') < 20_000) missing.push('there is no video')
  if (size('app.log') === 0) missing.push('the app has no log')
  if (size('report.html') < size('video.mp4')) missing.push('the report does not hold the video')
  if (one.id === 'B4' && !result.files.includes('crash.txt')) missing.push('there is no crash record')
  if (one.says !== undefined && !result.explanation.includes(one.says)) missing.push(`it says "${result.explanation}"`)
  if (one.place === true) {
    const wrong = await app.wrongPlace(one.update.behavior, result.explanation)
    if (wrong !== null) missing.push(wrong)
    else console.log(`  ${result.explanation}`)
  }
  const problems = result.steps.filter(({ what }) => /^(No |The video is not|Could not)/.test(what))
  missing.push(...problems.map(({ what, detail }) => `${what}: ${detail}`))
  missing.push(...result.extras.filter((extra) => !extra.passed).map((extra) => `${extra.name}: ${extra.detail}`))
  return missing
}

/** Torq's notes of the emulators it runs. */
const running = () => readdir(join(homedir(), '.torq/sim/running')).catch(() => [] as string[])
const before = await running()

/** Stops the emulator this script started, and no other one. */
async function stopOwn(): Promise<void> {
  if (serial !== null && (await torq('torq sim list', ['list'])).includes(serial))
    await torq(`torq sim stop ${serial}`, ['stop', serial])
  serial = null
}

async function check(one: Case, n: number): Promise<void> {
  await simBuild(one.build ?? embedded)
  await app.write(one.update)
  const native = join(app.root, 'android/gradle.properties')
  if (one.nativeChange === true) await edit(native, (text) => `${text}\ntorqProofChange=1\n`)
  const out = join(RESULTS, `${one.id}-${n}`)
  const args = ['check', '--build', buildDir, '--out', out, '--json', ...(one.args ?? [])]
  const started = Date.now()
  let downloaded = false
  let covered = false
  const cover = (text: string) => {
    // The launch after the download is the one that runs the update.
    if (downloaded && !covered && text.includes('Opened the app')) {
      covered = true
      setTimeout(() => {
        Bun.spawn(
          [ADB, ...(serial === null ? [] : ['-s', serial]), 'shell', 'am', 'start', '-a', 'android.settings.SETTINGS'],
          {
            stdout: 'ignore',
            stderr: 'ignore',
          },
        )
      }, 1500)
    }
    if (text.includes('downloaded the update')) downloaded = true
  }
  const ran = await run(
    `${one.id} ${n}`,
    [app.torq, 'sim', ...args, ...(serial === null ? ['--keep'] : ['--serial', serial])],
    app.root,
    one.cover === true ? cover : undefined,
  )
  if (one.nativeChange === true) await edit(native, (text) => text.replace('\ntorqProofChange=1\n', ''))
  let result: SimResult | null = null
  let got: string
  try {
    result = JSON.parse(ran.out) as SimResult
    got = result.result === undefined ? ran.out : `${result.result}${result.reason ? `/${result.reason}` : ''}`
  } catch {
    got = `no JSON: ${(ran.out + ran.err).slice(-500)}`
  }
  const right = one.want.split('|').some((want) => `${got}/`.startsWith(`${want}/`)) && ran.code === one.exitCode
  const missing = result === null ? [] : await missingEvidence(result, out, one)
  if (missing.length > 0) got += `, but ${missing.join(' and ')}`
  const passed = right && missing.length === 0
  rows.push({
    id: one.id,
    what: one.what,
    want: one.want,
    got: `${got}, exit ${ran.code}`,
    right,
    passed,
    seconds: Math.round((Date.now() - started) / 1000),
    timings: result?.timings ?? null,
  })
  console.log(
    `${passed ? 'ok  ' : 'WRONG'} ${one.id} ${n}: ${got}, exit ${ran.code} (wanted ${one.want}, ${one.exitCode})`,
  )
  if (!passed) console.log(ran.err.slice(-3000))
  await writeFile(join(RESULTS, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`)
  // The next check starts another emulator when this one died, or the rest would only say that it is gone.
  if (result === null || result.result === undefined || result.reason === 'sim_died') await stopOwn()
  else if (serial === null) {
    serial = /^(emulator-\d+)\s/m.exec(await torq('torq sim list', ['list']))?.[1] ?? null
    if (serial === null) console.log('The emulator is not running after the check, so the next one starts another.')
  }
}

/**
 * The publish guard, with the real bundlers: `publish --require-check` accepts the code that G1 checked and refuses other
 * code. This app never ran `torq deploy`, so the accepted publish ends for want of an admin token, which it reads after
 * the guard, and nothing is ever sent.
 */
async function guard(): Promise<void> {
  const passed = join(RESULTS, 'G1-1', 'result.json')
  if (!existsSync(passed) || !rows.some((row) => row.id === 'G1' && row.right)) return
  const cases: [string, ProofCode, string, (said: string) => boolean][] = [
    ['P1', ok, 'lets the checked code through', (said) => said.includes('no admin token')],
    ['P2', broken('throw-on-render'), 'refuses other code', (said) => said.includes('code hash: checked')],
  ]
  for (const [id, code, what, right] of cases) {
    await app.write(code)
    const started = Date.now()
    const args = ['publish', '--platform', 'android', '--require-check', passed]
    const ran = await run(`${id} publish`, [app.torq, ...args], app.root)
    const said = (ran.out + ran.err).trim()
    const good = ran.code !== 0 && right(said)
    rows.push({
      id,
      what: `publish --require-check ${what}`,
      want: what,
      got: good ? 'as expected' : said.slice(-300).replaceAll('\n', ' '),
      right: good,
      passed: good,
      seconds: Math.round((Date.now() - started) / 1000),
      timings: null,
    })
    console.log(`${good ? 'ok  ' : 'WRONG'} ${id}: ${said.slice(-800)}`)
  }
  await writeFile(join(RESULTS, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`)
}

/**
 * How long an update takes to build with its source map and without, and that its bytecode is the same either way. Two
 * updates of the same code differ in their release ids, and that alone moves the size by 4 bytes, so the bytecode is
 * compared by compiling one update's code again.
 */
async function mapCost(): Promise<void> {
  const started = Date.now()
  await app.write(ok)
  const input = {
    root: app.root,
    config: await readTorqConfig(app.root),
    ...detectFramework(app.root),
    build: JSON.parse(await readFile(join(buildDir, 'sim.json'), 'utf8')) as SimBuildInfo,
  }
  let again: (sourceMap: boolean) => Promise<{ bytecode: Uint8Array<ArrayBuffer> }> = () =>
    Promise.reject(new Error('no update'))
  const deps = {
    build: {
      ...realBuildDeps,
      compile: (...[nitro, code, options]: Parameters<typeof realBuildDeps.compile>) => {
        again = (sourceMap) => realBuildDeps.compile(nitro, code, { ...options, sourceMap })
        return again(options.sourceMap)
      },
    },
    rnBuild: {
      ...realRnBuildDeps,
      compile: (...[hermesc, code, options]: Parameters<typeof realRnBuildDeps.compile>) => {
        again = (sourceMap) => realRnBuildDeps.compile(hermesc, code, { ...options, sourceMap })
        return again(options.sourceMap)
      },
    },
  }
  const make = async (sourceMap: boolean) => {
    const at = performance.now()
    const made = await makeSignedPackage({ ...input, sourceMap }, deps)
    return { ms: Math.round(performance.now() - at), size: made.bytecode.length, code: made.codeSha256, map: made.sourceMap?.length } // prettier-ignore
  }
  // The bundler keeps what it has read, so the first one does not count.
  await make(true)
  const pairs = []
  for (let n = 0; n < 5; n++) pairs.push({ with: await make(true), without: await make(false) })
  const middle = (all: number[]): number => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] as number
  const all = pairs.flatMap((pair) => [pair.with, pair.without])
  const [withMap, without] = [middle(pairs.map((p) => p.with.ms)), middle(pairs.map((p) => p.without.ms))]
  const [one, other] = [(await again(true)).bytecode, (await again(false)).bytecode]
  const same = one.length > 0 && Buffer.compare(one, other) === 0
  const good =
    same &&
    new Set(all.map((made) => made.code)).size === 1 &&
    pairs.every((pair) => (pair.with.map ?? 0) > 0 && pair.without.map === undefined)
  console.log(JSON.stringify(pairs))
  const got = `${withMap} ms with, ${without} ms without (middle of 5), ${one.length} bytes of bytecode ${same ? 'that are the same' : `against ${other.length}, not the same`}, map ${pairs[0]?.with.map} bytes`
  rows.push({
    id: 'M1',
    what: 'builds the update with and without its source map',
    want: 'the same bytecode',
    got,
    right: good,
    passed: good,
    seconds: Math.round((Date.now() - started) / 1000),
    timings: null,
  })
  console.log(`${good ? 'ok  ' : 'WRONG'} M1: ${got}`)
  await writeFile(join(RESULTS, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`)
}

try {
  for (const one of plan) for (let n = 1; n <= one.times; n++) await check(one, n)
} finally {
  await stopOwn()
}
// The guard reads G1's result, so both go with the part that has it.
if (values.cases === undefined && plan.some((one) => one.id === 'G1')) {
  await guard()
  await mapCost()
}
const left = (await running()).filter((name) => !before.includes(name))
if (left.length > 0) throw new Error(`torq sim stop left ${left.join(', ')}`)

const ids = [...new Set(rows.map((row) => row.id))]
const table = [
  `| Case | Update | As expected | Results | Seconds |`,
  '|---|---|---|---|---|',
  ...ids.map((id) => {
    const of = rows.filter((row) => row.id === id)
    const took = of.map((row) => row.seconds)
    const got = [...new Set(of.map((row) => row.got.split('\n')[0]))].join('<br>')
    return `| ${id} | ${of[0]?.what} | ${of.filter((row) => row.passed).length} of ${of.length} | ${got} | ${Math.min(...took)} to ${Math.max(...took)} |`
  }),
].join('\n')
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY)
  await writeFile(process.env.GITHUB_STEP_SUMMARY, `### ${FRAMEWORK}\n\n${table}\n`, { flag: 'a' })
if (values.count !== true && rows.some((row) => !row.passed)) process.exit(1)
