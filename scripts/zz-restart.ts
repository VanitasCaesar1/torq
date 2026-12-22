import { spawnAdb } from '../packages/torq-cli/src/sim/adb'
import { startEmulator } from '../packages/torq-cli/src/sim/emulator'
/**
 * Proves `torq sim check` on a real emulator (docs/designs/simulators.md, "Verification Plan"): makes an app, packs and
 * installs the CLI as a user would, and checks that each update gets the result it should.
 *
 *   bun scripts/sim-proof.ts --framework react-native|nitro-ui [--work <dir>] [--cases <id[:n],...>] [--image plain] [--count]
 *
 * It needs what `torq sim doctor` asks for: x86_64 Linux with KVM. It accepts Google's Android SDK licence, so run it
 * only where that is yours to accept. `--cases G1:25,B2:5` runs those cases, that many times each; without it every case
 * runs once. The first check starts Torq's own emulator with `--keep`; the others use it with `--serial`.
 *
 * `--count` ends well whatever the results are, for a caller that reads `results.json` (scripts/sim-count.ts).
 *
 * `--work` (default `<tmp>/torq-sim-proof-<framework>`) holds the app, `logs/`, and `results/` with a folder per check
 * and `results.json`. Each run makes the app anew.
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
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
  },
  { id: 'B3', what: 'throws at 3 seconds', update: broken('throw-at-3s'), want: 'rolled_back/js_error', exitCode: 2 },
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
const plan = (values.cases?.split(',') ?? mine.map((one) => one.id)).map((entry) => {
  const [id, times = '1'] = entry.split(':')
  const found = mine.find((one) => one.id === id)
  if (found === undefined || !(Number(times) >= 1)) throw new Error(`--cases: "${entry}" is no case of ${FRAMEWORK}`)
  return { ...found, times: Number(times) }
})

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

await simBuild({ behavior: 'embedded' })
const MODES = (process.env.MODES ?? '0').split(',').map(Number)
const MINUTES = Number(process.env.MINUTES ?? '15')
const APP = 'com.helloworld'
const apk = (await Array.fromAsync(new Bun.Glob('**/*.apk').scan({ cwd: buildDir, absolute: true })))[0]!
const emulator = await startEmulator({ env: process.env, image: 'google_apis', log: console.log })
const adb = spawnAdb(emulator.adb, emulator.env)
const raw = (args: string[], ms = 60_000) => adb(['-s', emulator.serial, ...args], ms)
const dev = async (command: string): Promise<string> => {
  const { code, stdout, stderr } = await raw(['shell', command])
  return `${new TextDecoder().decode(stdout)}${code === 0 ? '' : ` [${code}] ${stderr}`}`.trim()
}
const picture = async (): Promise<Uint8Array> => (await raw(['exec-out', 'screencap', '-p'])).stdout
console.log(new TextDecoder().decode((await raw(['install', '-r', apk], 180_000)).stdout))
await raw(['root'])
await Bun.sleep(4000)
await raw(['wait-for-device'])
const activity = (await dev(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${APP}`))
  .split('\n')
  .at(-1)!
await dev(`am start -n ${activity}`)
await Bun.sleep(8000)
const good = (await picture()).length
await writeFile(join(RESULTS, 'good.png'), await picture())
console.log('a drawn screen has', good, 'bytes;', activity)
// Makes the file the app waits for as soon as the home screen removes its panel, which begins its transitions.
const GO = `/data/data/${APP}/files/spike-go`
const watch = () =>
  Bun.spawn(
    [
      emulator.adb,
      '-s',
      emulator.serial,
      'shell',
      `logcat -T 1 -v raw -s ActivityTaskManager:D | while read -r line; do case "$line" in *deleteTaskFragment*) touch ${GO}; chmod 666 ${GO};; esac; done`,
    ],
    {
      stdout: 'ignore',
      stderr: 'ignore',
      stdin: 'ignore',
      env: { ...process.env, ...emulator.env } as Record<string, string>,
    },
  )
let watcher = watch()
/** A phone that has just started: only then does the home screen have a panel to remove. */
async function startAgain(): Promise<void> {
  watcher.kill()
  await dev('reboot')
  await Bun.sleep(8000)
  await raw(['wait-for-device'], 180_000)
  for (let look = 0; look < 90; look++) {
    if ((await dev('getprop sys.boot_completed').catch(() => '')) === '1') break
    await Bun.sleep(2000)
  }
  await raw(['root'])
  await Bun.sleep(3000)
  await raw(['wait-for-device'])
  await dev('input keyevent WAKEUP; wm dismiss-keyguard; input keyevent HOME')
  await Bun.sleep(4000)
  watcher = watch()
  await Bun.sleep(500)
}
const ROUNDS_PER_START = 8
const HOME_APP = (
  await dev('cmd package resolve-activity --brief -c android.intent.category.HOME -a android.intent.action.MAIN')
)
  .split('\n')
  .at(-1)!
  .split('/')[0]!
console.log('the home screen is', HOME_APP)
const OFFSETS = [0, 40, 80, 120, 160, 200, 250, 300, 350, 400, 500, 600, 750, 900]
const count = new Map<
  string,
  { all: number; black: number; taken: number; area: number; starts: number; left: number }
>()
const kept = new Set<number>()
const until = Date.now() + MINUTES * 60_000
/** A transition of the home screen that existed when the restart's activity started and was sent after that. */
function tookIn(log: string): boolean {
  const clock = (text: string) => {
    const [h, m, s] = text.split(':').map(Number)
    return h! * 3600 + m! * 60 + s!
  }
  const lines = log.split('\n')
  const start = lines.find((line) => /START u0 .*TorqRestart/.test(line))
  if (start === undefined) return false
  const at = clock(start.split(/\s+/)[1]!)
  return lines.some((line) => {
    const found = /Finish Transition \(#\d+\): created at \d\d-\d\d ([\d:.]+).* sent=([\d.]+)ms/.exec(line)
    if (found === null) return false
    const made = clock(found[1]!)
    const id = /\(#(\d+)\)/.exec(line)![1]
    const home = lines.some(
      (one) =>
        one.includes(`Sent Transition (#${id})`) &&
        one.includes('triggerTask = null') &&
        one.includes('RemoteTransition {'),
    )
    return home && made < at && made + Number(found[2]) / 1000 > at
  })
}
let round = 0
let load: ReturnType<typeof Bun.spawn>[] = []
while (Date.now() < until) {
  if (round > 0 && round % ROUNDS_PER_START === 0) await startAgain()
  // Each start of the phone begins with the other way.
  const mode = MODES[(round + Math.floor(round / ROUNDS_PER_START)) % MODES.length]!
  // Every other pass over the modes has the machine busy, as a host that records and streams is.
  const busy = Math.floor(round / ROUNDS_PER_START) % 3 === 2
  round++
  if (busy) load = [1, 2, 3].map(() => Bun.spawn(['sh', '-c', 'while :; do :; done']))
  await dev(`am force-stop ${APP}`)
  await dev('input keyevent HOME')
  await Bun.sleep(1500)
  await dev(`rm -f ${GO}`)
  // From the middle of the launch's animation to a screen that stands still.
  // The same moment for each way before the next one.
  const delay = OFFSETS[Math.floor((round - 1) / MODES.length) % OFFSETS.length]!
  const recording = raw(['shell', 'screenrecord --time-limit 12 --size 606x1280 /sdcard/spike.mp4'], 60_000)
  const since = `"${await dev("date '+%m-%d %H:%M:%S.000'")}"`
  await dev(`am start -n ${activity} --ei spikeDelay ${delay} --ei spikeMode ${mode}`)
  const startsIn = (text: string) =>
    text.split('\n').filter((line) => new RegExp(`Start proc \\d+:${APP}/`).test(line)).length
  let log = ''
  let restarted = false
  // The app waits 9 s for the home screen. A restart that has begun gets 20 s to start the app again.
  for (let waited = 0; waited < 30; waited++) {
    await Bun.sleep(1000)
    log = await dev(`logcat -d -v threadtime -T ${since}`)
    restarted = log.includes('spike restart, mode')
    if (!restarted && waited >= 11) break
    if (restarted && startsIn(log) >= 2) break
  }
  await Bun.sleep(busy ? 5000 : 3500)
  for (const one of load) one.kill()
  load = []
  log = await dev(`logcat -d -v threadtime -T ${since}`)
  let png = await picture()
  // A slow start is not a black window.
  for (let look = 0; look < 4 && png.length < good * 0.7; look++) {
    await Bun.sleep(2000)
    png = await picture()
  }
  const key = `mode ${mode}${busy ? ', busy' : ''}`
  const row = count.get(key) ?? { all: 0, black: 0, taken: 0, area: 0, starts: 0, left: 0 }
  count.set(key, row)
  if (!restarted) {
    console.log(`round ${round}: no restart, after ${delay} ms`)
    continue
  }
  row.all++
  // Whether the home screen's transition was still being put together when the restart began.
  if (tookIn(log)) row.taken++
  // What went before the black window: Android sent the whole area of the apps to the back.
  if (/DefaultTaskDisplayArea[^{}]*\}\} m=TO_BACK/.test(log)) row.area++
  // One start by this script and one by the restart.
  const starts = startsIn(log)
  if (starts !== 2) {
    row.starts++
    console.log(`round ${round}, ${key}: ${starts} starts of the app`)
  }
  const left = (await dev('dumpsys activity activities'))
    .split('\n')
    .filter((line) => /\* Hist .*TorqRestart/.test(line))
  if (starts !== 2 || left.length > 0)
    await writeFile(join(RESULTS, `odd-${round}-mode${mode}.txt`), log + (await dev('dumpsys activity activities')))
  if (left.length > 0) {
    row.left++
    console.log(`round ${round}, ${key}: left behind: ${left[0]!.trim()}`)
  }
  if (png.length >= good * 0.7) {
    await dev('pkill -INT screenrecord')
    await recording
    // One film of each way, to look at.
    if (!busy && delay >= 400 && !kept.has(mode)) {
      kept.add(mode)
      await raw(['pull', '/sdcard/spike.mp4', join(RESULTS, `good-mode${mode}.mp4`)])
    }
    continue
  }
  row.black++
  console.log(
    `round ${round}, ${key}: BLACK, taken in ${tookIn(log)}, ${png.length} bytes, restarted after ${delay} ms`,
  )
  const name = `${round}-mode${mode}${busy ? '-busy' : ''}`
  await writeFile(join(RESULTS, `${name}.png`), png)
  for (const [what, command] of [
    ['log', 'logcat -d -v threadtime'],
    ['window', 'dumpsys window windows; dumpsys window transitions; dumpsys input | head -150'],
    ['activity', 'dumpsys activity activities'],
    ['sf', 'dumpsys SurfaceFlinger'],
    ['shell', 'dumpsys activity service SystemUIService WMShell'],
  ] as const)
    await writeFile(join(RESULTS, `${name}.${what}.txt`), await dev(command))
  await recording
  await raw(['pull', '/sdcard/spike.mp4', join(RESULTS, `${name}.mp4`)])
  await Bun.sleep(8000)
  console.log('  after 20 s more:', (await picture()).length >= good * 0.7 ? 'drawn' : 'still black')
  // What brings it back.
  await dev(`am start -n ${activity}`)
  await Bun.sleep(2500)
  let back = (await picture()).length >= good * 0.7
  console.log('  opened again while in front:', back ? 'drawn' : 'still black')
  if (!back) {
    await dev('input keyevent HOME')
    await Bun.sleep(2500)
    await dev(`am start -n ${activity}`)
    await Bun.sleep(3000)
    back = (await picture()).length >= good * 0.7
    console.log('  home, then opened:', back ? 'drawn' : 'still black')
  }
  if (!back) {
    await dev(`am force-stop ${APP}; am start -n ${activity}`)
    await Bun.sleep(5000)
    console.log('  closed, then opened:', (await picture()).length >= good * 0.7 ? 'drawn' : 'still black')
  }
}
for (const [key, row] of count)
  console.log(
    `RESULT ${key}: ${row.black} black of ${row.all}; taken into the home screen's transition ${row.taken}, sent to the back ${row.area}, wrong starts ${row.starts}, left behind ${row.left}`,
  )
watcher.kill()
await emulator.stop()
process.exit(0)
