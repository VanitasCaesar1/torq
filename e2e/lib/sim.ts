// `torq sim check`'s steps (torq-cli's `src/sim/`) against the harness's compiled Android device: the real Kotlin store
// and the real launch JavaScript. The check runs in a child process (lib/sim-child.ts) with a fake `adb` on its PATH
// (lib/fake-adb.ts), and this file answers that `adb` as an Android with the app on it would. So a change in what the
// SDK sends, or in what the check reads, fails here.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { generateKeyPair, sha256Hex, type Framework } from 'torq-protocol'
import { signedRelease } from '../../packages/torq-cli/src/commands/publish'
import { SIM_CHANNEL, SIM_SERVER, type SimBuildInfo } from '../../packages/torq-cli/src/sim/build'
import type { SimResult, SimResultName } from '../../packages/torq-cli/src/sim/types'
import { Device, type Behavior } from './device'
import type { FakeAdbAnswer } from './fake-adb'
import { E2E, REPO, WORK } from './paths'
import type { LocalServer } from './server'
import type { SimChildInput } from './sim-child'
import { assert, assertEqual, check, section, setCheckPrefix } from './util'
import { adminJson } from './world'

/** Its own app id, so anything a check sent to the harness's server would show under it. */
const APP_ID = 'sim-check-e2e'
const APPLICATION_ID = 'dev.torq.e2esim'
const SERIAL = 'emulator-e2e'
const HERMES_VERSION = 96
const NATIVE_CLASS = 'e2e.Present'
const SPEED = 10
/** Cases at once. Each is one device program and one check; the device's launches take turns on this thread. */
const AT_ONCE = 3
const CASE_DEADLINE_MS = 90_000

interface Case {
  framework: Framework
  name: string
  /** What the update does on the device. */
  update: Behavior
  /** The class the update says it needs; the build has `NATIVE_CLASS` only. */
  requires?: string
  result: SimResultName
  reason: string | null
  exitCode: number
  /** Android's reason for the process that ended by itself, as the check reads it from `exit-info`. */
  closedBy?: string
}

const SHARED: Omit<Case, 'framework'>[] = [
  { name: 'a good update', update: 'ok', result: 'healthy', reason: null, exitCode: 0 },
  { name: 'a JavaScript error', update: 'js_error', result: 'rolled_back', reason: 'js_error', exitCode: 2 },
  {
    name: 'a native crash',
    update: 'native_fatal',
    result: 'rolled_back',
    reason: 'not_marked',
    exitCode: 2,
    closedBy: 'APP CRASH(NATIVE)',
  },
  {
    name: 'a startup throw',
    update: 'startup_throw',
    result: 'rolled_back',
    reason: 'not_marked',
    exitCode: 2,
    closedBy: 'APP CRASH(EXCEPTION)',
  },
  { name: 'the built-in code loaded', update: 'hook_miss', result: 'inconclusive', reason: 'hook_miss', exitCode: 3 },
]

const CASES: Case[] = [
  ...SHARED.map((entry): Case => ({ ...entry, framework: 'nitro-ui' })),
  {
    framework: 'nitro-ui',
    name: 'a native class the build lacks',
    update: 'ok',
    requires: 'e2e.Missing',
    result: 'refused',
    reason: 'incompatible',
    exitCode: 2,
  },
  ...SHARED.map((entry): Case => ({ ...entry, framework: 'react-native' })),
]

/**
 * The Android the fake `adb` talks to: whether the app is installed, its process, the reverse, the crash buffer, the
 * exit records, and a `Device` as the app. A launch runs after `am start` has its answer, because the device's native
 * calls block this thread.
 */
class FakeAndroid {
  installed = false
  pid: number | null = null
  readonly reversed = new Map<number, number>()
  stayAwake: string | null = '0'
  launches = 0
  /** Commands the fake does not know, and launches that threw. The case fails on either. */
  readonly problems: string[] = []
  private nextPid = 4000
  private crashes: string[] = []
  /** Where the crash buffer was when the check read the clock. */
  private since = 0
  /** Why the app's processes ended, newest first. */
  private exits: { pid: number; why: string }[] = []
  private work: Promise<void> = Promise.resolve()

  constructor(
    private readonly device: Device,
    private readonly framework: Framework,
    private readonly behavior: Behavior,
  ) {}

  /** Starts the device program and loads what its first request needs, so the check does not time that. */
  warmUp(): void {
    this.device.restartStore()
    this.device.bridge.call('fetchLaunch', { url: 'http://127.0.0.1:9/v1/launch', body: '{}', deadlineMs: 500 })
    this.clearData()
  }

  /** Resolves when no launch is running. */
  idle(): Promise<void> {
    return this.work
  }

  private clearData(): void {
    rmSync(this.device.dir, { recursive: true, force: true })
    mkdirSync(this.device.dir, { recursive: true })
  }

  private open(): void {
    const pid = this.nextPid++
    this.pid = pid
    this.launches++
    setTimeout(() => {
      this.work = this.work.then(() => this.launch(pid)).catch((error) => void this.problems.push(String(error)))
    }, 5)
  }

  private async launch(pid: number): Promise<void> {
    if (this.pid !== pid) return
    const { crashed, reloads } = await this.device.coldLaunch()
    if (this.pid !== pid) return
    if (crashed) {
      this.crashes.push(this.crashRecord(pid))
      this.end(
        this.behavior === 'native_fatal'
          ? 'reason=5 (APP CRASH(NATIVE)) subreason=0 (UNKNOWN) status=6'
          : 'reason=4 (APP CRASH(EXCEPTION)) subreason=0 (UNKNOWN) status=0',
      )
    } else if (reloads > 0 && this.framework === 'react-native') {
      // A React Native rollback ends the process and starts a new one; NitroUI reloads in the same one.
      this.end('reason=2 (SIGNALED) subreason=0 (UNKNOWN) status=9')
      this.pid = this.nextPid++
    }
  }

  private end(why: string): void {
    if (this.pid !== null) this.exits.unshift({ pid: this.pid, why })
    this.pid = null
  }

  /** `dumpsys activity exit-info`, as Android 15 prints it. */
  private exitInfo(): string {
    const records = this.exits.map(
      ({ pid, why }, index) => `        ApplicationExitInfo #${index}:
          timestamp=2026-12-22 04:00:09.000 pid=${pid} realUid=10157 packageUid=10157 definingUid=10157 user=0
          process=${APPLICATION_ID} ${why}
          importance=100 pss=0.00 rss=0.00 description=crash state=empty trace=null
`,
    )
    return `ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)
  package: ${APPLICATION_ID}
    Historical Process Exit for uid=10157
${records.join('')}`
  }

  /** What `logcat -b crash` holds after the process died, in `threadtime` form. */
  private crashRecord(pid: number): string {
    const line = (writer: number, tag: string, text: string) =>
      `12-22 04:00:09.000  ${writer}  ${writer} F ${tag}: ${text}`
    if (this.behavior === 'native_fatal')
      return [
        line(9001, 'DEBUG   ', '*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***'),
        line(9001, 'DEBUG   ', `pid: ${pid}, tid: ${pid}, name: mqt_v_js  >>> ${APPLICATION_ID} <<<`),
        line(9001, 'DEBUG   ', 'signal 6 (SIGABRT), code -1 (SI_QUEUE), fault addr --------'),
      ].join('\n')
    return [
      line(pid, 'AndroidRuntime', 'FATAL EXCEPTION: mqt_v_js'),
      line(pid, 'AndroidRuntime', `Process: ${APPLICATION_ID}, PID: ${pid}`),
      line(pid, 'AndroidRuntime', 'com.facebook.react.common.JavascriptException: Error: boom'),
    ].join('\n')
  }

  /** One `adb` call, as `src/sim/adb.ts` makes them. */
  adb(args: string[]): { code: number; stdout: string | Uint8Array; stderr: string } {
    const answer = (stdout: string | Uint8Array = '') => ({ code: 0, stdout, stderr: '' })
    const unknown = () => {
      this.problems.push(`adb ${args.join(' ')}`)
      return { code: 1, stdout: '', stderr: `the fake adb does not know: ${args.join(' ')}\n` }
    }
    if (args[0] !== '-s' || args[1] !== SERIAL) return unknown()
    const [command, ...rest] = args.slice(2)
    switch (command) {
      case 'install': {
        const apk = rest.at(-1) as string
        if (!existsSync(apk)) return { code: 1, stdout: '', stderr: `adb: failed to stat ${apk}\n` }
        this.installed = true
        return answer('Success\n')
      }
      case 'uninstall':
        this.installed = false
        this.pid = null
        this.exits = []
        this.clearData()
        return answer('Success\n')
      case 'reverse': {
        if (rest[0] === '--remove') {
          this.reversed.delete(Number(rest[1]?.slice('tcp:'.length)))
          return answer()
        }
        const [from, to] = rest.map((part) => Number(part.slice('tcp:'.length))) as [number, number]
        this.reversed.set(from, to)
        // The app asks `SIM_SERVER`, which on the sim leads to this port here.
        if (from === Number(new URL(SIM_SERVER).port)) this.device.options.server = `http://127.0.0.1:${to}`
        return answer()
      }
      case 'logcat':
        return answer(this.crashes.slice(this.since).join('\n'))
      case 'exec-out':
        return answer(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      case 'shell':
        return this.shell(rest.join(' ')) ?? unknown()
    }
    return unknown()
  }

  private shell(command: string): { code: number; stdout: string; stderr: string } | null {
    const answer = (stdout = '') => ({ code: 0, stdout, stderr: '' })
    const activity = `${APPLICATION_ID}/.MainActivity`
    if (command === `pm path ${APPLICATION_ID}`)
      return answer(this.installed ? `package:/data/app/${APPLICATION_ID}/base.apk\n` : '')
    if (command.startsWith('cmd package resolve-activity') && command.endsWith(APPLICATION_ID))
      return this.installed ? answer(`priority=0\n${activity}\n`) : answer('No activity found\n')
    if (command === `am start -n '${activity}'`) {
      if (!this.installed || !this.reversed.has(Number(new URL(SIM_SERVER).port)))
        return { code: 1, stdout: '', stderr: 'Error: the app is not installed, or nothing is reversed\n' }
      this.open()
      return answer('Starting: Intent\n')
    }
    if (command === `am force-stop ${APPLICATION_ID}`) {
      this.end('reason=10 (USER REQUESTED) subreason=21 (FORCE STOP) status=0')
      return answer()
    }
    if (command === `dumpsys activity exit-info ${APPLICATION_ID}`) return answer(this.exitInfo())
    if (command === `pidof ${APPLICATION_ID}`) return answer(this.pid === null ? '' : `${this.pid}\n`)
    if (command.startsWith('dumpsys activity activities'))
      return answer(
        `  topResumedActivity=ActivityRecord{a1 u0 ${activity} t9}\n  mKeyguardShowing=false\n  mWakefulness=Awake\n`,
      )
    if (command === 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard') return answer()
    if (command === 'settings get global stay_on_while_plugged_in') return answer(`${this.stayAwake ?? 'null'}\n`)
    if (command === 'settings delete global stay_on_while_plugged_in') {
      this.stayAwake = null
      return answer()
    }
    const put = /^settings put global stay_on_while_plugged_in (\d+)$/.exec(command)
    if (put) {
      this.stayAwake = put[1] as string
      return answer()
    }
    if (command.startsWith('date ')) {
      this.since = this.crashes.length
      return answer('12-22 04:00:00\n')
    }
    return null
  }
}

interface Ran {
  result: SimResult
  exitCode: number
  log: string
  android: FakeAndroid
  root: string
}

async function runCase(entry: Case, index: number): Promise<Ran> {
  const dir = join(WORK, 'sim', String(index))
  await rm(dir, { recursive: true, force: true })
  const root = join(dir, 'root')
  const bin = join(dir, 'bin')
  await mkdir(root, { recursive: true })
  await mkdir(bin, { recursive: true })

  // A sim build and an update signed for it, as `torq sim build` and the check's packaging step leave them. The harness
  // cannot build an app, so the APK is a placeholder and the bundle carries only a Hermes header.
  const keys = await generateKeyPair()
  const publicKey = `${keys.keyId}:${keys.publicSpkiBase64}`
  const frameworkId = randomBytes(32).toString('hex')
  const bytecode = new Uint8Array(256)
  bytecode.set([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, HERMES_VERSION, 0, 0, 0])
  bytecode.set(randomBytes(200), 12)
  const releaseId = Bun.randomUUIDv7()
  const requires = entry.framework === 'react-native' ? [] : [entry.requires ?? NATIVE_CLASS]
  const { text, signature } = await signedRelease(
    {
      releaseId,
      platform: 'android',
      framework: entry.framework,
      frameworkId,
      bytecode,
      requires: { classes: requires, images: [], fonts: [], reportsFrames: false, hasAssetsMarker: false },
    },
    { keyId: keys.keyId, appId: APP_ID, channel: SIM_CHANNEL, createdAt: new Date().toISOString() },
    keys.privatePem,
  )
  const apk = join(dir, 'app.apk')
  await writeFile(apk, 'not a real APK')
  const codeSha256 = await sha256Hex(bytecode)
  const info: SimBuildInfo = {
    v: 1,
    appId: APP_ID,
    applicationId: APPLICATION_ID,
    framework: entry.framework,
    frameworkId,
    abi: 'x86_64',
    apkSha256: await sha256Hex(new TextEncoder().encode('not a real APK')),
    commit: null,
    dirty: false,
    codeSha256,
    versionName: '1.0.0',
    versionCode: 1,
    publicKey,
    privateKey: keys.privatePem,
    madeAt: new Date().toISOString(),
    torqVersion: 'e2e',
  }
  const server = join(REPO, 'packages/torq-server')
  const input: SimChildInput = {
    id: `e2e-${index}`,
    root,
    out: join(dir, 'out'),
    serial: SERIAL,
    apk,
    info,
    update: {
      platform: 'android',
      releaseId,
      manifest: text,
      signature,
      bytecodeBase64: Buffer.from(bytecode).toString('base64'),
      bundleSha256: codeSha256,
      frameworkId,
      codeSha256,
      assetsSha256: null,
    },
    files: {
      bunFile: join(server, 'dist/bun.js'),
      migrationsDir: join(server, 'migrations'),
      assetsDir: join(server, 'assets'),
    },
    speed: SPEED,
  }
  const inputFile = join(dir, 'input.json')
  await writeFile(inputFile, JSON.stringify(input))

  const device = new Device({
    kind: 'kotlin',
    platform: 'android',
    framework: entry.framework,
    // Set by `adb reverse`, before the app is first opened.
    server: 'http://127.0.0.1:9',
    appId: APP_ID,
    channel: SIM_CHANNEL,
    publicKeys: [publicKey],
    frameworkId,
    hermesVersion: HERMES_VERSION,
    classes: entry.framework === 'react-native' ? [] : [NATIVE_CLASS],
    images: [],
    name: `sim-${index}`,
  })
  device.behaviors.set(releaseId, entry.update)
  const android = new FakeAndroid(device, entry.framework, entry.update)
  let control: ReturnType<typeof Bun.serve> | null = null
  try {
    android.warmUp()
    control = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const { code, stdout, stderr } = android.adb((await request.json()) as string[])
        return Response.json({ code, stdout: Buffer.from(stdout).toString('base64'), stderr } satisfies FakeAdbAnswer)
      },
    })
    const adb = join(bin, 'adb')
    await writeFile(adb, `#!/bin/sh\nexec "${process.execPath}" "${join(E2E, 'lib/fake-adb.ts')}" "$@"\n`)
    await chmod(adb, 0o755)
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      E2E_ADB_URL: `http://127.0.0.1:${control.port}`,
      // With either set, the check would use the machine's real adb.
      ANDROID_HOME: undefined,
      ANDROID_SDK_ROOT: undefined,
    }
    const child = Bun.spawn([process.execPath, join(E2E, 'lib/sim-child.ts'), inputFile], {
      cwd: dir,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: CASE_DEADLINE_MS,
    })
    const [exitCode, stdout, log] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    await writeFile(join(dir, 'check.log'), log)
    await android.idle()
    if (!stdout.startsWith('{')) throw new Error(`the check printed no result (exit ${exitCode}):\n${log}`)
    return { result: JSON.parse(stdout) as SimResult, exitCode, log, android, root }
  } finally {
    await control?.stop(true)
    device.stop()
  }
}

function assertRan(entry: Case, { result, exitCode, log, android, root }: Ran): void {
  try {
    assertEqual(android.problems, [], 'what the fake adb could not do')
    assertEqual(
      { result: result.result, reason: result.reason, exitCode: result.exitCode, process: exitCode },
      { result: entry.result, reason: entry.reason, exitCode: entry.exitCode, process: entry.exitCode },
      'the result',
    )
    // Only the update's own error is believed at once; a dead or hung app must fail twice.
    const runs = entry.reason === 'not_marked' ? 2 : 1
    assertEqual(result.attempts.length, runs, 'attempts')
    assertEqual(
      result.steps.filter((step) => step.what === 'The app closed by itself').map((step) => step.detail),
      entry.closedBy === undefined ? [] : Array.from({ length: runs }, () => `Android's reason: ${entry.closedBy}`),
      "Android's exit reason, as the check read it",
    )
    assert(android.launches >= 2, `the app was opened ${android.launches} times`)
    assertEqual(android.installed, false, 'the app is installed after the check')
    assertEqual([...android.reversed], [], 'the reverses left')
    assertEqual(android.stayAwake, '0', "Android's stay-awake setting")
    assert(!existsSync(join(root, '.torq/sim/borrowed', `${SERIAL}.json`)), 'the record of the borrowed sim is left')
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nthe check said:\n${log}`, {
      cause: error,
    })
  }
}

/** Runs every case, a few at a time, then records one check for each. `server` is the harness's own, which no check asks. */
export async function simScenario(server: LocalServer): Promise<void> {
  setCheckPrefix('')
  section('torq sim check (its real steps, a fake adb, the Kotlin store and real launch code)')
  const ran: Promise<Ran>[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      while (next < CASES.length) {
        const index = next++
        ran[index] = runCase(CASES[index] as Case, index)
        // A case that threw fails its own check below.
        await ran[index].catch(() => undefined)
      }
    }),
  )

  for (const [index, entry] of CASES.entries()) {
    const expected = entry.reason === null ? entry.result : `${entry.result}, ${entry.reason}`
    await check(`sim check, ${entry.framework}: ${entry.name} is ${expected}, and nothing is left`, async () => {
      assertRan(entry, await (ran[index] as Promise<Ran>))
      return `exit ${entry.exitCode}`
    })
  }

  await check("sim check: the harness's own server got nothing from the checks", async () => {
    const query = new URLSearchParams({ appId: APP_ID, platform: 'android', channel: SIM_CHANNEL })
    const { releases } = await adminJson<{ releases: unknown[] }>(server, `/v1/admin/releases?${query}`)
    const { rows } = await adminJson<{ rows: unknown[] }>(server, `/v1/admin/insights?${query}&days=90`)
    assertEqual({ releases: releases.length, insights: rows.length }, { releases: 0, insights: 0 }, 'under its app id')
  })
}
