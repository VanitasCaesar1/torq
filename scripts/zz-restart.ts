/**
 * Edge cases of the restart on Android (docs/designs/react-native.md, "Reload (R8)"). This branch is not merged.
 *
 * Makes a React Native app in three variants, boots an emulator and runs each trick with several versions of the
 * restart. A round in which the awkward moment did not happen is counted as missed, whatever else it showed.
 *
 *   API=34 bun scripts/zz-restart.ts --work <dir>
 *
 * Modes: 0 before any fix, 7 the shipped fix (47f10ce4, unchanged files), 8 the version before it (a5dcda09), 9 the fix
 * without screenOrientation="locked", 10 the fix with the app's theme set before super.onCreate. Two ideas on top of the
 * fix: 11 starts the app without CLEAR_TASK in a locked task before Android 9, 12 ends the old app after the page's first
 * frame.
 */
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { spawnAdb } from '../packages/torq-cli/src/sim/adb'
import { createProofApp, edit } from './lib/proof-app'

const { values } = parseArgs({ options: { work: { type: 'string' } } })
const REPO = resolve(import.meta.dir, '..')
const WORK = resolve(values.work!)
const LOGS = join(WORK, 'logs')
const RESULTS = join(WORK, 'results')
const APP = 'com.helloworld'
const API = Number(process.env.API!)
const HOME = process.env.ANDROID_HOME!
const MINUTES = Number(process.env.MINUTES ?? '32')

const env = { ...process.env, TORQ_EXPERIMENTAL_SIM: '1', GITHUB_ACTIONS: undefined }
let step = 0
const sh = async (label: string, cmd: string[], options: { cwd?: string } = {}): Promise<string> => {
  step += 1
  const started = Date.now()
  const proc = Bun.spawn(cmd, { cwd: options.cwd ?? WORK, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  const code = await proc.exited
  const name = `${String(step).padStart(3, '0')}-${label.replace(/[^a-z0-9]+/gi, '-')}.log`
  await writeFile(join(LOGS, name), `$ ${cmd.join(' ')}\n${out}\n${err}\n[exit ${code}]\n`)
  console.log(`${label}: exit ${code}, ${Math.round((Date.now() - started) / 1000)} s`)
  if (code !== 0) throw new Error(`${label} failed (exit ${code})\n${(out + err).slice(-4000)}`)
  return out + err
}

await mkdir(LOGS, { recursive: true })
await mkdir(RESULTS, { recursive: true })
const packs = join(WORK, 'packs')
await sh('pack the packages', ['bun', join(REPO, 'scripts/pack.ts'), '--out', packs], { cwd: REPO })
const packed = await readdir(packs)
const tarball = (name: string): string =>
  join(
    packs,
    packed.find((one) => one.startsWith(`${name}-`))!,
  )
const app = await createProofApp({ framework: 'react-native', work: WORK, sh, tarball })
const torq = (label: string, args: string[]) => sh(label, [app.torq, 'sim', ...args], { cwd: app.root })
await torq('torq sim setup', ['setup', '--accept-android-licenses', '--image', 'google_apis'])

// The variants of the app: an app of one orientation, and an app whose theme lets the page below shine through.
type Variant = 'plain' | 'standard' | 'landscape' | 'translucent'
const main = join(app.root, 'android/app/src/main')
const VARIANTS: [Variant, string, string, string][] = [
  ['plain', '', '', ''],
  // An app whose activity has no launch mode, which Android starts in a task by other rules.
  ['standard', 'AndroidManifest.xml', 'android:launchMode="singleTask"', 'android:launchMode="standard"'],
  [
    'landscape',
    'AndroidManifest.xml',
    'android:name=".MainActivity"',
    'android:name=".MainActivity" android:screenOrientation="landscape"',
  ],
  [
    'translucent',
    'res/values/styles.xml',
    '<!-- Customize your theme here. -->',
    '<item name="android:windowIsTranslucent">true</item>',
  ],
]
for (const [variant, file, from, to] of VARIANTS) {
  if (file !== '') await edit(join(main, file), (text) => text.replace(from, to))
  await rm(join(app.root, '.torq/sim/builds'), { recursive: true, force: true })
  const out = join(WORK, `build-${variant}`)
  await torq(`torq sim build, ${variant}`, ['build', '--abi', 'x86_64', '--out', out])
  const apk = (await Array.fromAsync(new Bun.Glob('**/*.apk').scan({ cwd: out, absolute: true })))[0]!
  await cp(apk, join(WORK, `${variant}.apk`))
  if (file !== '') await edit(join(main, file), (text) => text.replace(to, from))
}

const child = Bun.spawn(
  [
    join(HOME, 'emulator/emulator'),
    ...'-avd spike -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect -accel on -port 5554'.split(
      ' ',
    ),
  ],
  {
    stdout: Bun.file(join(LOGS, 'emulator.log')),
    stderr: Bun.file(join(LOGS, 'emulator-err.log')),
    env: { ...process.env, ANDROID_SDK_ROOT: HOME },
  },
)
const adb = spawnAdb(join(HOME, 'platform-tools/adb'), process.env)
const raw = (args: string[], ms = 60_000) => adb(['-s', 'emulator-5554', ...args], ms)
const dev = async (command: string, ms?: number): Promise<string> => {
  const { code, stdout, stderr } = await raw(['shell', command], ms)
  return `${new TextDecoder().decode(stdout)}${code === 0 ? '' : ` [${code}] ${stderr}`}`.trim()
}
await raw(['wait-for-device'], 300_000)
for (let look = 0; look < 150 && (await dev('getprop sys.boot_completed')) !== '1'; look++) await Bun.sleep(2000)
if ((await dev('getprop sys.boot_completed')) !== '1') {
  child.kill()
  throw new Error('the emulator did not start')
}
await Bun.sleep(15_000)
await raw(['root'])
await Bun.sleep(4000)
await raw(['wait-for-device'])
console.log('Android', await dev('getprop ro.build.version.release'), 'API', await dev('getprop ro.build.version.sdk'))
await dev('settings put global hide_error_dialogs 1')
await dev('settings put system screen_off_timeout 1800000')
await dev('settings put system accelerometer_rotation 0; settings put system user_rotation 0')
await dev('logcat -G 16M')
// Android 10's emulator goes to a sleep with the screen from which adb does not come back.
await dev('echo torqspike > /sys/power/wake_lock')
// Without a lock screen: a round behind one proves nothing.
console.log('lock screen off:', await dev('locksettings set-disabled true; svc power stayon true; wm dismiss-keyguard'))
console.log(
  'freezer:',
  (await dev('dumpsys activity | grep -iE "use_freezer|freeze_debounce|useFreezer"')).slice(0, 400),
)

interface Picture {
  width: number
  height: number
  rgba: Uint8Array
}
const picture = async (): Promise<Picture | null> => {
  const bytes = (await raw(['exec-out', 'screencap'])).stdout
  if (bytes.length < 16) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const [width, height] = [view.getUint32(0, true), view.getUint32(4, true)]
  return { width, height, rgba: bytes.subarray(bytes.length - width * height * 4) }
}
/** The proof app is a white page with some dark text. How much of the middle of the screen is white, and dark. */
const measure = (one: Picture | null) => {
  if (one === null) return { white: 0, ink: 0 }
  let [all, white, ink] = [0, 0, 0]
  for (let y = Math.floor(one.height * 0.12); y < one.height * 0.88; y += 2)
    for (let x = Math.floor(one.width * 0.08); x < one.width * 0.92; x += 2) {
      const at = (y * one.width + x) * 4
      const light = (one.rgba[at]! + one.rgba[at + 1]! + one.rgba[at + 2]!) / 3
      all++
      if (light > 235) white++
      else if (light < 140) ink++
    }
  return { white: white / all, ink: ink / all }
}
const isApp = (one: Picture | null): boolean => {
  const { white, ink } = measure(one)
  return white > 0.9 && ink > 0.0005 && ink < 0.08
}
const topActivity = async (): Promise<string> =>
  /(?:mResumedActivity|topResumedActivity|ResumedActivity)[:=] ?ActivityRecord\{\S+ \S+ (\S+)/.exec(
    await dev('dumpsys activity activities'),
  )?.[1] ?? 'none'
/** What is in front: the window with the focus, and whether a lock screen shows. A pass needs both to be right. */
const front = async (): Promise<{ ok: boolean; text: string }> => {
  const focus = /mCurrentFocus=Window\{\S+ (?:\S+ )?(\S+)\}/.exec(
    await dev("dumpsys window | grep mCurrentFocus | grep -v '=null'"),
  )?.[1]
  const lock = /[kK]eyguardShowing=(\w+)/.exec(await dev('dumpsys activity activities'))?.[1]
  const top = await topActivity()
  return {
    ok: focus === `${APP}/${APP}.MainActivity` && lock !== 'true' && top.includes('.MainActivity'),
    text: `focus ${focus ?? 'none'}, lock screen ${lock ?? 'unknown'}, top ${top}`,
  }
}
/** Waits until the app is drawn and in front. The milliseconds it took, or null. */
const drawn = async (within: number, wide = false): Promise<{ after: number; seen: Picture } | null> => {
  const started = Date.now()
  do {
    const seen = await picture()
    if (seen !== null && isApp(seen) && (!wide || seen.width > seen.height) && (await front()).ok)
      return { after: Date.now() - started, seen }
    await Bun.sleep(400)
  } while (Date.now() - started < within)
  return null
}
const pidOf = async (name: string): Promise<string> =>
  // Android 7's `ps` has other columns, and takes no options.
  (await dev(API < 26 ? 'ps' : 'ps -A -o USER,PID,NAME'))
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find((line) => line.at(-1) === name)?.[1] ?? ''
const mark = (text: string) => dev(`log -t TorqSpike "${text}"`)
const lockState = async () =>
  /mLockTaskModeState=(\w+)/.exec(await dev('dumpsys activity activities'))?.[1] ?? 'unknown'

/** How much a frame looks like the home screen (the correlation of the two), -1 to 1. */
const correlation = (a: Uint8Array, b: Uint8Array): number => {
  let [sa, sb, saa, sbb, sab] = [0, 0, 0, 0, 0]
  for (let i = 0; i < a.length; i++) {
    sa += a[i]!
    sb += b[i]!
    saa += a[i]! * a[i]!
    sbb += b[i]! * b[i]!
    sab += a[i]! * b[i]!
  }
  const n = a.length
  const spread = Math.sqrt((saa / n - (sa / n) ** 2) * (sbb / n - (sb / n) ** 2))
  return spread < 1 ? 0 : (sab / n - (sa / n) * (sb / n)) / spread
}
/** The film starts on the home screen. Whether that screen came back after the app was first drawn. */
async function homeInFilm(film: string): Promise<{ note: string; seen: boolean | null }> {
  const [w, h] = [76, 160]
  const proc = Bun.spawn(
    ['ffmpeg', '-v', 'error', '-i', film, '-vf', `fps=30,scale=${w}:${h}`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'],
    { stdout: 'pipe', stderr: 'ignore' },
  )
  const all = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  const [top, bottom] = [Math.floor(h * 0.08) * w, Math.floor(h * 0.92) * w]
  const frames = Array.from({ length: Math.floor(all.length / (w * h)) }, (_, i) =>
    all.subarray(i * w * h + top, i * w * h + bottom),
  )
  if (frames.length < 30) return { note: `film of ${frames.length} frames`, seen: null }
  const [home, last] = [frames[0]!, frames.at(-1)!]
  const difference = (a: Uint8Array, b: Uint8Array) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]!), 0) / a.length
  const apart = difference(home, last)
  const first = frames.findIndex((one) => difference(one, last) < apart * 0.1)
  if (correlation(home, last) > 0.5 || apart < 10) return { note: 'the film does not start at home', seen: null }
  const later = frames.slice(first)
  const likes = later.map((one) => correlation(one, home))
  const blank = later.filter((one) => difference(one, last) > 1.5).length
  const most = Math.max(...likes)
  const count = likes.filter((like) => like > 0.6).length
  return {
    note: `film: app at ${(first / 30).toFixed(1)} s, then ${blank} other frames of ${later.length}, likeness to home at most ${most.toFixed(2)} (app ${correlation(last, home).toFixed(2)}), ${count} frames of home`,
    seen: count > 0,
  }
}

type Trick = 'plain' | 'landscape' | 'translucent' | 'late-second' | 'kiosk' | 'kiosk-again' | 'kiosk-sleep'
type Step = [Variant, Trick, number, number]
const PLAN: Step[] = [
  ['landscape', 'landscape', 7, 2],
  ['translucent', 'translucent', 7, 3],
  ['translucent', 'translucent', 12, 3],
  ['plain', 'plain', 7, 2],
  ['plain', 'plain', 12, 2],
  ['plain', 'kiosk', 7, 4],
  ['plain', 'kiosk', 0, 3],
  ['plain', 'kiosk', 11, 4],
  ['plain', 'kiosk-again', 7, 4],
  ['plain', 'kiosk-again', 11, 2],
  ['plain', 'kiosk-sleep', 7, 3],
  ['plain', 'kiosk-sleep', 11, 4],
  ['standard', 'kiosk', 7, 2],
  ['standard', 'kiosk', 11, 4],
  ['standard', 'kiosk-sleep', 11, 2],
]
const rows = new Map<string, { all: number; bad: number; missed: number }>()
const until = Date.now() + MINUTES * 60_000
let installed = ''
let owner = false
const activity = `${APP}/.MainActivity`
const restart = (mode: number, extra = '') =>
  dev(`am broadcast -a dev.torq.spike.RESTART -p ${APP} --ei mode ${mode} ${extra}`)

for (const [variant, trick, mode, times] of PLAN) {
  if (installed !== variant) {
    await dev(`am force-stop ${APP}`)
    const { stdout, stderr } = await raw(['install', '-r', join(WORK, `${variant}.apk`)], 300_000)
    console.log(`install ${variant}:`, new TextDecoder().decode(stdout).trim(), stderr.trim())
    installed = variant
  }
  const kiosk = trick.startsWith('kiosk')
  if (kiosk && !owner) {
    owner = true
    await dev(`am force-stop ${APP}`)
    const said = await dev(`dpm set-device-owner ${APP}/com.margelo.nitro.torq.reactnative.SpikeAdmin`)
    console.log('device owner:', said.slice(0, 300))
  }
  const key = `${trick}${variant === 'standard' ? ' standard' : ''} mode ${mode}`
  const row = { all: 0, bad: 0, missed: 0 }
  rows.set(key, row)
  for (let round = 1; round <= times && Date.now() < until; round++) {
    const name = `${key.replace(' mode ', '-m').replace(' ', '-')}-${round}`
    const problems: string[] = []
    const missed: string[] = []
    const notes: string[] = []
    row.all++
    if (kiosk) {
      await dev('input keyevent WAKEUP')
      await dev('am task lock stop')
      for (const one of [APP, `${APP}:torq_restart`]) await dev(`kill -9 ${(await pidOf(one)) || 99999}`)
    } else await dev(`am force-stop ${APP}`)
    await dev('input keyevent WAKEUP; wm dismiss-keyguard; input keyevent HOME')
    await Bun.sleep(1500)
    await dev('logcat -b all -c; logcat -b events -c; logcat -c')
    const films =
      trick === 'translucent' ||
      trick === 'plain' ||
      trick === 'kiosk' ||
      trick === 'kiosk-again' ||
      (trick === 'landscape' && round === 1)
    const film = films
      ? raw(['shell', 'screenrecord --time-limit 60 --size 606x1280 /sdcard/spike.mp4'], 90_000)
      : undefined
    if (films) await Bun.sleep(1500)
    await dev(`am start -n ${activity}${kiosk ? ' --activity-clear-task' : ''}`)
    let restarts = 1
    const before = await drawn(40_000, trick === 'landscape')
    if (before === null) missed.push(`the app was not drawn before the restart: ${(await front()).text}`)
    await Bun.sleep(1500)

    if (trick === 'landscape') {
      if (before !== null && before.seen.width < before.seen.height) missed.push('the app was not in landscape')
      await restart(mode, '--ez watch true')
      await Bun.sleep(2500)
      const after = await drawn(15_000)
      if (after === null) problems.push('not drawn')
      else if (after.seen.width < after.seen.height) problems.push('drawn in portrait')
      await mark('app drawn again')
      await Bun.sleep(2000)
    }

    if (trick === 'translucent' || trick === 'plain') {
      await restart(mode)
      await Bun.sleep(2500)
      const after = await drawn(15_000)
      if (after === null) problems.push('not drawn')
      const started = Date.now()
      while (/Hist .*TorqRestart/.test(await dev('dumpsys activity activities')) && Date.now() - started < 16_000)
        await Bun.sleep(500)
      notes.push(`the page left ${Date.now() - started} ms after the app was seen`)
      await Bun.sleep(1500)
      if ((await drawn(4_000)) === null) problems.push('not drawn once the page left')
    }

    if (trick === 'late-second') {
      restarts = 2
      await restart(mode)
      const asked = Date.now()
      await Bun.sleep(2500)
      if ((await drawn(15_000)) === null) problems.push('not drawn after the first restart')
      await Bun.sleep(Math.max(0, asked + 29_000 - Date.now()))
      const pid = await pidOf(`${APP}:torq_restart`)
      const group = pid === '' ? '' : ((await dev(`cat /proc/${pid}/cgroup`)).match(/^0::(\S+)/m)?.[1] ?? '')
      const frozen = group === '' ? 'none' : await dev(`cat /sys/fs/cgroup${group}/cgroup.freeze`)
      notes.push(`before the second restart: page process ${pid || 'gone'}, cgroup.freeze ${frozen}`)
      await restart(mode)
      await Bun.sleep(2500)
      if ((await drawn(15_000)) === null) problems.push('not drawn after the second restart')
      // A late exit of the page's process would show by now.
      await Bun.sleep(4000)
    }

    if (kiosk) {
      await dev(`am broadcast -a dev.torq.spike.LOCK -p ${APP} --ez always ${trick === 'kiosk-again'}`)
      await Bun.sleep(2500)
      if ((await lockState()) !== 'LOCKED') missed.push(`the lock was ${await lockState()} before the restart`)
    }
    if (trick === 'kiosk' || trick === 'kiosk-again') {
      const watching = dev(
        `p=; n=0; while [ $n -lt 80 ]; do s=$(dumpsys activity activities | grep -o 'mLockTaskModeState=[A-Z_]*' | head -1); [ "$s" != "$p" ] && log -t TorqSpike "$s"; p=$s; n=$((n+1)); done; log -t TorqSpike "looked $n times"`,
      )
      await Bun.sleep(600)
      await restart(mode)
      await Bun.sleep(2500)
      if ((await drawn(15_000)) === null) problems.push('not drawn')
      const state = await lockState()
      if (state !== 'LOCKED') problems.push(`the lock is ${state}`)
      await watching
      await Bun.sleep(1000)
    }
    if (trick === 'kiosk-sleep') {
      const pid = await pidOf(APP)
      const sleep = dev(
        `n=0; while [ -d /proc/${pid} ] && [ $n -lt 2000 ]; do sleep 0.01; n=$((n+1)); done; log -t TorqSpike "old process gone, looks=$n"; input keyevent SLEEP; log -t TorqSpike "sleep sent"`,
      )
      await Bun.sleep(700)
      await restart(mode, '--ez hold true')
      await sleep
      await Bun.sleep(12_000)
      notes.push(`asleep: ${(await dev('dumpsys power | grep -m1 mWakefulness=')).trim()}, lock ${await lockState()}`)
      await mark('wake')
      await dev('input keyevent WAKEUP')
      const after = await drawn(10_000)
      if (after === null) problems.push(`not drawn 10 s after waking, ${(await front()).text}`)
      else notes.push(`drawn ${after.after} ms after waking`)
      const state = await lockState()
      if (state !== 'LOCKED') problems.push(`the lock is ${state}`)
      await Bun.sleep(4000)
    }

    // The end of every round: the app itself is in front, whatever the trick saw before.
    const at = await front()
    const end = await picture()
    if (!isApp(end) || !at.ok) problems.push(`at the end: ${isApp(end) ? 'app' : 'other'} picture, ${at.text}`)
    const log = await dev('logcat -d -b all -v threadtime')
    const lines = log.split('\n')
    const find = (pattern: RegExp, from = 0): number => {
      const at = lines.slice(from).findIndex((line) => pattern.test(line))
      return at < 0 ? -1 : at + from
    }
    const asked = find(/TorqSpike: restart asked/)
    if (asked < 0) missed.push('no restart was asked')
    const oldPid = /pid=(\d+)/.exec(lines[asked] ?? '')?.[1] ?? '0'
    // From the restart on: Android starts a device owner's process again by itself after the kill between two rounds.
    const count = (pattern: RegExp) => lines.slice(Math.max(0, asked)).filter((line) => pattern.test(line)).length
    const starts = count(new RegExp(`ActivityManager: Start proc \\d+:${APP}/`))
    const pages = count(new RegExp(`ActivityManager: Start proc \\d+:${APP}:torq_restart/`))
    notes.push(`page processes started: ${pages}`)
    if (starts !== restarts) problems.push(`${starts} starts of the app after ${restarts} restarts`)
    if (/TorqSpike: restart refused/.test(log)) problems.push('the restart was refused')
    for (const [at, line] of lines.entries()) {
      if (!line.includes('FATAL EXCEPTION')) continue
      const what = lines.slice(at + 1, at + 4).map((one) => one.replace(/^.*AndroidRuntime: /, ''))
      const ours = what.some((one) => one.includes(`Process: ${APP}`))
      ;(ours ? problems : notes).push(`crash: ${what.join(' / ').slice(0, 300)}`)
    }
    const pagesLeft = async () =>
      (await dev('dumpsys activity activities')).split('\n').filter((line) => /Hist .*TorqRestart/.test(line))
    // A page is often still closing at the first look.
    if ((await pagesLeft()).length > 0) await Bun.sleep(3000)
    const left = await pagesLeft()
    if (film !== undefined) await dev('pkill -INT screenrecord')
    if (left.length > 0 && !kiosk) {
      await dev('input keyevent HOME')
      await Bun.sleep(3000)
      notes.push(`after HOME ${(await pagesLeft()).length} pages`)
    }
    // Mode 11 keeps its page under the app: Android does not close the first activity of a locked task.
    if (left.length > 0) (mode === 11 ? notes : problems).push(`the page is still there: ${left[0]!.trim()}`)

    if (trick === 'landscape' && asked >= 0) {
      const turns = lines
        .slice(asked)
        .map((line) => /TorqSpike: (\w+) \d+ rotation=(\d)/.exec(line))
        .filter((one) => one !== null)
      const own = lines
        .slice(asked)
        .filter((line) => /Device reconfigured|orientation changed|rotation changed/i.test(line))
      notes.push(`rotations: ${turns.map((one) => `${one[1]} ${one[2]}`).join(', ')}; other lines: ${own.length}`)
      if (!turns.some((one) => one[1] === 'page')) missed.push('the page logged no rotation')
      if (turns.some((one) => one[2] === '0' || one[2] === '2')) problems.push('the screen turned to portrait')
    }
    if (trick === 'translucent' && !/translucent=true/.test(log) && ![0, 10].includes(mode))
      missed.push('the page did not have a translucent theme')
    if (trick === 'late-second' && asked >= 0) {
      const second = find(/TorqSpike: restart asked/, asked + 1)
      const between = lines.slice(asked, second < 0 ? undefined : second)
      const froze = between.filter((line) => /am_freeze|\bfroze|freezing/i.test(line) && line.includes('torq_restart'))
      const thawed = between.filter((line) => /am_unfreeze|unfroze/i.test(line) && line.includes('torq_restart'))
      notes.push(`frozen ${froze.length}, thawed ${thawed.length} before the second restart`)
      if (!notes.some((note) => note.endsWith('cgroup.freeze 1'))) missed.push('the page process was not frozen')
    }
    if ((trick === 'kiosk' || trick === 'kiosk-again') && asked >= 0) {
      const time = (line: string) => Date.parse(`2026-${line.slice(0, 18).replace(' ', 'T')}Z`)
      const states = lines.slice(asked).filter((line) => /TorqSpike: (mLockTaskModeState|lock |looked)/.test(line))
      const zero = time(lines[asked]!)
      notes.push(states.map((line) => `${time(line) - zero} ms ${line.replace(/^.*TorqSpike: (mLockTaskModeState=)?/, '')}`).join(', ')) // prettier-ignore
    }
    if (trick === 'kiosk-sleep' && asked >= 0) {
      const died = find(new RegExp(`am_proc_died.*\\b${oldPid}\\b|\\(pid ${oldPid}\\) has died`), asked)
      const off = find(/TorqSpike: hold over interactive=false/, asked)
      const launch = find(/START u0 .*cmp=com\.helloworld\/\.MainActivity/, asked + 1)
      const wake = find(/TorqSpike: wake/, asked)
      if (died < 0 || off < 0) missed.push(`old process died at line ${died}, screen off at ${off}`)
      else if (died > off) missed.push('the screen went off before the old process died')
      else if (launch >= 0 && launch < off) missed.push('the app was started before the screen went off')
      else if (launch >= 0 && launch < wake)
        missed.push('the app was started while the screen was off, so no page waited')
      notes.push(launch < 0 ? 'no start of the app' : launch < wake ? 'started while asleep' : 'started after waking')
    }

    if (film !== undefined) {
      await dev('pkill -INT screenrecord')
      await film
      await raw(['pull', '/sdcard/spike.mp4', join(RESULTS, `${name}.mp4`)])
      if (trick !== 'landscape') {
        const home = await homeInFilm(join(RESULTS, `${name}.mp4`))
        notes.push(home.note)
        if (home.seen === true) problems.push('the home screen showed')
      }
    }
    if (trick === 'kiosk') {
      await dev('logcat -c')
      await dev('input keyevent BACK')
      await Bun.sleep(3500)
      const again = (await dev('logcat -d -b all')).split('\n').filter((line) => /START u0 .*helloworld/.test(line))
      notes.push(`after BACK: ${(await front()).text}, app drawn ${isApp(await picture())}, lock ${await lockState()}, ${again.length} starts`) // prettier-ignore
    }
    const verdict = missed.length > 0 ? 'missed' : problems.length > 0 ? 'bad' : 'good'
    if (verdict !== 'good') row[verdict]++
    console.log(
      `${name}: ${verdict}${[...missed, ...problems].map((one) => `; ${one}`).join('')} [${notes.join('; ')}]`,
    )
    if (round > 1 && verdict === 'good') continue
    await writeFile(join(RESULTS, `${name}.log.txt`), log)
    await writeFile(join(RESULTS, `${name}.png`), (await raw(['exec-out', 'screencap', '-p'])).stdout)
    await writeFile(
      join(RESULTS, `${name}.state.txt`),
      `${JSON.stringify(measure(end))}\n${await dev('dumpsys activity activities; dumpsys window displays')}`,
    )
  }
}
for (const [key, row] of rows)
  console.log(`RESULT API ${API} ${key}: ${row.bad} bad, ${row.missed} missed of ${row.all}`)
child.kill()
process.exit(0)
