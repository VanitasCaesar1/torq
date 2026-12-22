import { spawnAdb } from '../packages/torq-cli/src/sim/adb'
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
const API = process.env.API!
const HOME = process.env.ANDROID_HOME!
const ADB_AT = join(HOME, 'platform-tools/adb')
const child = Bun.spawn(
  [
    join(HOME, 'emulator/emulator'),
    '-avd',
    'spike',
    '-no-window',
    '-no-audio',
    '-no-boot-anim',
    '-no-snapshot',
    '-gpu',
    'swiftshader_indirect',
    '-accel',
    'on',
    '-port',
    '5554',
  ],
  {
    stdout: Bun.file(join(LOGS, 'emulator.log')),
    stderr: Bun.file(join(LOGS, 'emulator-err.log')),
    env: { ...process.env, ANDROID_SDK_ROOT: HOME },
  },
)
const adb = spawnAdb(ADB_AT, process.env)
const emulator = { serial: 'emulator-5554', stop: async () => child.kill() }
const raw = (args: string[], ms = 60_000) => adb(['-s', emulator.serial, ...args], ms)
const dev = async (command: string): Promise<string> => {
  const { code, stdout, stderr } = await raw(['shell', command])
  return `${new TextDecoder().decode(stdout)}${code === 0 ? '' : ` [${code}] ${stderr}`}`.trim()
}
const picture = async (): Promise<Uint8Array> => (await raw(['exec-out', 'screencap', '-p'])).stdout
await raw(['wait-for-device'], 300_000)
for (let look = 0; look < 150 && (await dev('getprop sys.boot_completed')) !== '1'; look++) await Bun.sleep(2000)
if ((await dev('getprop sys.boot_completed')) !== '1') {
  child.kill()
  throw new Error('the emulator did not start')
}
await Bun.sleep(8000)
console.log('Android', await dev('getprop ro.build.version.release'), 'API', await dev('getprop ro.build.version.sdk'))
console.log(new TextDecoder().decode((await raw(['install', '-r', apk], 180_000)).stdout))
await raw(['root'])
await Bun.sleep(4000)
await raw(['wait-for-device'])
const activity = `${APP}/.MainActivity`
await dev(`am start -n ${activity}`)
await Bun.sleep(8000)
const good = (await picture()).length
await writeFile(join(RESULTS, 'good.png'), await picture())
console.log('a drawn screen has', good, 'bytes;', activity)
if (good < 10_000) throw new Error('the app did not draw')
const LEVEL = Number(API)
type Trick =
  | 'plain'
  | 'twice'
  | 'webview'
  | 'turn'
  | 'home'
  | 'plain-old'
  | 'pinned'
  | 'over-lock'
  | 'over-lock-old'
  | 'kiosk'
  | 'kiosk-old'
const PHASES: Trick[][] = [
  ['plain', 'twice', 'webview', 'turn', 'home', 'plain-old', 'pinned'],
  ['kiosk', 'kiosk-old'],
  // Last: what they leave of a lock screen would stand in front of the others.
  LEVEL >= 29 ? ['over-lock', 'over-lock-old'] : [],
]
const front = async (): Promise<string> =>
  /mCurrentFocus=(.*)/.exec(await dev('dumpsys window windows; dumpsys window displays'))?.[1] ?? 'none'
if (LEVEL >= 26) await dev('locksettings set-disabled true')
await dev('svc power stayon true')
const rows = new Map<string, { all: number; bad: number }>()
const drawn = async (): Promise<boolean> => {
  for (let look = 0; look < 6; look++) {
    if ((await picture()).length >= good * 0.7) return true
    await Bun.sleep(1500)
  }
  return false
}
await dev('settings put system accelerometer_rotation 0')
const lockState = async () =>
  /mLockTaskModeState=(\w+)/.exec(await dev('dumpsys activity activities'))?.[1] ?? 'unknown'
for (const [phase, TRICKS] of PHASES.entries()) {
  if (phase === 1) {
    await dev(`am force-stop ${APP}`)
    console.log(
      'device owner:',
      (await dev(`dpm set-device-owner ${APP}/com.margelo.nitro.torq.reactnative.SpikeAdmin`)).slice(0, 200),
    )
  }
  if (TRICKS.length === 0) continue
  const until = Date.now() + (phase === 0 ? MINUTES : 5) * 60_000
  for (let round = phase * 1000; Date.now() < until; round++) {
    const trick = TRICKS[round % TRICKS.length]!
    await dev(`am force-stop ${APP}`)
    await dev(phase === 2 ? 'input keyevent HOME' : 'input keyevent WAKEUP; wm dismiss-keyguard; input keyevent HOME')
    await Bun.sleep(700)
    const files = `/data/data/${APP}/files`
    await dev(
      trick === 'webview'
        ? `touch ${files}/spike-webview; chmod 666 ${files}/spike-webview`
        : `rm -f ${files}/spike-webview`,
    )
    const over = trick.startsWith('over-lock')
    const kiosk = trick.startsWith('kiosk')
    if (kiosk) {
      await dev('am task lock stop')
      await dev(`kill -9 $(pidof ${APP})`)
      await Bun.sleep(1000)
    }
    await dev(over ? `touch ${files}/spike-show; chmod 666 ${files}/spike-show` : `rm -f ${files}/spike-show`)
    if (over) {
      await dev('locksettings set-pin 1111')
      await dev('input keyevent SLEEP')
      await Bun.sleep(1500)
      await dev('input keyevent WAKEUP')
      await Bun.sleep(1000)
    }
    await dev('logcat -c')
    const delay = trick === 'pinned' ? 4000 : (kiosk || over ? 1800 : 300) + ((round * 337) % 2500)
    const film = raw(['shell', 'screenrecord --time-limit 15 --size 606x1280 /sdcard/spike.mp4'], 60_000)
    await dev(
      `am start -n ${activity} --ei spikeDelay ${delay} --ei spikeMode ${trick.endsWith('-old') ? 0 : 7} --ei spikeTwice ${trick === 'twice' ? 1 : 0} --ei spikeKiosk ${kiosk ? 1 : 0}${kiosk ? ' --activity-clear-task' : ''}`,
    )
    if (trick === 'pinned') {
      await Bun.sleep(1500)
      const task = /#(\d+)[^\n]*com\.helloworld/.exec(
        await dev('dumpsys activity activities | grep -E "Task|ActivityRecord"'),
      )?.[1]
      await dev(`am task lock ${task}`)
      await Bun.sleep(3000)
    }
    if (trick === 'turn') {
      await Bun.sleep(delay + 150)
      await dev('settings put system user_rotation 1')
      await Bun.sleep(3000)
      await dev('settings put system user_rotation 0')
    }
    if (trick === 'home') {
      await Bun.sleep(delay + 50)
      await dev('input keyevent HOME')
      await Bun.sleep(5000)
      await dev(`am start -n ${activity}`)
    }
    await Bun.sleep(trick === 'twice' ? delay + 7000 : 5000)
    const seen = await drawn()
    await Bun.sleep(3500)
    const focus = await front()
    const log = await dev('logcat -d -v threadtime')
    const starts = log.split('\n').filter((line) => new RegExp(`Start proc \\d+:${APP}/`).test(line)).length
    const fatal = log
      .split('\n')
      .filter((line) => /FATAL EXCEPTION|AndroidRuntime: java|Using WebView from more/.test(line))
    const left = (await dev('dumpsys activity activities'))
      .split('\n')
      .filter((line) => /\* ?Hist .*TorqRestart/.test(line))
    const problems: string[] = []
    if (!seen) problems.push('not drawn')
    if (!focus.includes(`${APP}.MainActivity`)) problems.push(`in front: ${focus}`)
    const state = trick === 'pinned' || kiosk ? await lockState() : ''
    if (kiosk && state !== 'LOCKED') problems.push(`the kiosk lock is ${state}`)
    if (trick === 'pinned' && !(log.includes('spike refused') && starts === 1))
      problems.push(`pinned ${state}, starts ${starts}`)
    if (trick === 'pinned') await dev('am task lock stop')
    if (over) await dev('locksettings clear --old 1111; wm dismiss-keyguard')
    if (trick === 'home' ? starts < 2 || starts > 3 : starts !== (trick === 'twice' ? 3 : trick === 'pinned' ? 1 : 2))
      problems.push(`${starts} starts`)
    if (fatal.length > 0) problems.push(fatal[0]!)
    if (left.length > 0) problems.push(`left behind ${left[0]!.trim()}`)
    const row = rows.get(trick) ?? { all: 0, bad: 0 }
    rows.set(trick, row)
    row.all++
    await dev('pkill -INT screenrecord')
    await film
    if (row.all === 1 || problems.length > 0)
      await raw(['pull', '/sdcard/spike.mp4', join(RESULTS, `${trick}-${round}.mp4`)])
    if (problems.length === 0) continue
    row.bad++
    console.log(`round ${round}, ${trick}, after ${delay} ms: ${problems.join('; ')}`)
    await writeFile(join(RESULTS, `${trick}-${round}.png`), await picture())
    await writeFile(join(RESULTS, `${trick}-${round}.log.txt`), log)
    await writeFile(
      join(RESULTS, `${trick}-${round}.windows.txt`),
      await dev('dumpsys activity activities; dumpsys window windows'),
    )
  }
}
for (const [key, row] of rows) console.log(`RESULT API ${API} ${key}: ${row.bad} bad of ${row.all}`)
await emulator.stop()
process.exit(0)
