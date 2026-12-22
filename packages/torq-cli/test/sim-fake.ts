// A sim with no Android: it answers the `adb` calls of a check, and the app on it asks the check's local server over HTTP
// as the SDK does (one request per launch, the outcome of an update as an event). Its clock is the check's clock: waiting
// runs what is due, so a check of several minutes ends in well under a second.
import { readFileSync } from 'node:fs'
import type { LaunchEvent, LaunchResponse } from 'torq-protocol'
import type { AdbRunner } from '../src/sim/adb'
import type { Clock } from '../src/sim/check'

/** What the update does when it runs. */
export type Behaviour =
  | 'ok'
  | 'throws'
  /** The framework's own code throws while the update starts: an error with no place in the update's code. */
  | 'throws_native'
  | 'crashes'
  | 'killed'
  | 'hangs'
  | 'refuses'
  | 'unknown_reason'
  | 'hash'
  | 'hook_miss'
  | 'hook_not_run'
  | 'silent'

export interface FakeApp {
  applicationId: string
  appId: string
  frameworkId: string
  framework?: 'react-native'
  /** The reason on the `js_error` event of the app as built. */
  embeddedReason?: string
  update: Behaviour
  /** What the update does in the second run of a check, when that differs. */
  updateAgain?: Behaviour
  /** The app as built: `dies` when it opens, `dies_once` only the first time, `silent` never asks, `js_error` runs and reports an error. */
  embedded?: 'ok' | 'dies' | 'dies_once' | 'silent' | 'js_error'
  /** SDK before 0.6.0: the outcome of a run goes out with the next launch. */
  oldSdk?: boolean
  /** False: Android notes nothing about a process it ended. */
  exitRecords?: false
  waitOnLaunch?: boolean
  /** Opening the app to its first request. */
  startMs?: number
  /** How long the bundle takes to arrive. */
  downloadMs?: number
}

const LAUNCHER = 'MainActivity'

export class FakeSim {
  readonly calls: string[] = []
  readonly clock: Clock
  /** The app's installed copy: the APK's path here, and what the SDK keeps on the device. */
  installed: {
    apk: string
    staged: string | null
    ran: string | null
    failed: string[]
    events: LaunchEvent[]
  } | null = null
  settings: { stayAwake: string | null } = { stayAwake: '0' }
  reversed = new Map<number, number>()
  locked = false
  /** How long the lock screen of a phone without a code stays after it was asked to go. */
  unlocksAfter = Number.POSITIVE_INFINITY
  uninstallFails = false
  awake = true
  /** An activity that is drawn over the app from its next launch on. */
  covered: string | null = null
  api = 35
  abi = 'x86_64'
  emulator = true
  installError: string | null = null
  /** After this many `adb` calls the sim is gone. */
  diesAfter = Number.POSITIVE_INFINITY
  installs = 0
  launches = 0
  /** The most processes of the app that were closed by `am force-stop` while an update was in its health window. */
  closedInWindow = 0

  private time = Date.parse('2026-12-22T04:00:00.000Z')
  private timers: { at: number; pid: number; run: () => Promise<void> | void }[] = []
  private pid: number | null = null
  private nextPid = 4000
  private crashes = ''
  private exits: string[] = []
  private windowEndsAt = 0
  private unlockAt = Number.POSITIVE_INFINITY

  constructor(
    readonly serial: string,
    readonly app: FakeApp,
  ) {
    this.clock = { now: () => this.time, sleep: (ms) => this.pass(ms) }
  }

  private async pass(ms: number): Promise<void> {
    const until = this.time + ms
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      this.timers.splice(this.timers.indexOf(due), 1)
      this.time = Math.max(this.time, due.at)
      // What a process planned ends with it.
      if (due.pid === this.pid) await due.run()
    }
    this.time = until
  }

  private later(ms: number, run: () => Promise<void> | void): void {
    this.timers.push({ at: this.time + ms, pid: this.pid as number, run })
  }

  // ---- the app -----------------------------------------------------------------------------------------------------

  private event(type: LaunchEvent['type'], updateId: string, reason?: string): void {
    this.installed?.events.push({
      id: Bun.randomUUIDv7(),
      type,
      updateId,
      ...(reason === undefined ? {} : { reason }),
      day: new Date(this.time).toISOString().slice(0, 10),
    })
  }

  private get behaviour(): Behaviour {
    return this.installs > 1 ? (this.app.updateAgain ?? this.app.update) : this.app.update
  }

  private open(): void {
    const { app, installed } = this
    if (installed === null) throw new Error('not installed')
    this.launches++
    this.pid = this.nextPid++
    if (installed.ran !== null) {
      // It ran and never reached the end of its window.
      installed.failed.push(installed.ran)
      this.event('failed', installed.ran, 'not_marked')
      installed.ran = null
      installed.staged = null
    }
    if (installed.staged !== null) return this.runUpdate(installed.staged)
    if (app.embedded === 'dies' || (app.embedded === 'dies_once' && this.launches === 1))
      return this.later(300, () => this.die('signal 11 (SIGSEGV), code 1'))
    if (app.embedded === 'silent') return
    if (app.embedded === 'js_error') this.event('js_error', 'embedded', app.embeddedReason ?? 'js_error')
    this.later(app.startMs ?? 1_200, () => this.ask(null))
  }

  private runUpdate(id: string): void {
    const { installed } = this
    if (installed === null) return
    const fail = (reason: string) => {
      installed.ran = null
      installed.staged = null
      installed.failed.push(id)
      this.event('failed', id, reason)
    }
    const start = this.app.startMs ?? 1_200
    installed.ran = id
    this.windowEndsAt = this.time + start + 5_000
    switch (this.behaviour) {
      case 'ok':
        this.later(start + 5_000, async () => {
          installed.ran = null
          this.event('applied', id)
          if (this.app.oldSdk === true) this.later(60_000, () => undefined)
          else await this.ask(id)
        })
        if (this.app.oldSdk === true) this.later(100, () => this.ask(id))
        return
      case 'throws':
      case 'throws_native':
        // React Native: the process ends itself with SIGKILL and a new one runs the code from before.
        this.later(start, () => {
          fail(this.behaviour === 'throws' ? 'js_error@App.js:12:3' : 'js_error')
          this.pid = null
          this.open()
        })
        return
      case 'crashes':
        return this.later(start, () => this.die('signal 6 (SIGABRT), code -1 (SI_QUEUE)'))
      case 'killed':
        return this.later(start, () => {
          if (this.app.exitRecords !== false) this.exited('3 (LOW_MEMORY)')
          this.pid = null
        })
      case 'hangs':
      case 'silent':
        return
      default: {
        const reasons = {
          refuses: 'incompatible',
          unknown_reason: 'a_new_one',
          hash: 'hash',
          hook_miss: 'hook_miss',
          hook_not_run: '',
        }
        const reason = reasons[this.behaviour as keyof typeof reasons]
        if (reason === '') {
          installed.ran = null
          this.event('hook_not_run', 'embedded')
        } else fail(reason)
        this.later(start, () => this.ask(null))
      }
    }
  }

  private die(signal: string): void {
    const stamp = '12-22 04:00:09.000'
    const { applicationId } = this.app
    this.crashes += `${stamp}  ${this.pid}  ${this.pid} F libc    : Fatal ${signal} in tid 1 (mqt_v_js), pid ${this.pid}
${stamp}  9001  9001 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***
${stamp}  9001  9001 F DEBUG   : pid: ${this.pid}, tid: 1, name: mqt_v_js  >>> ${applicationId} <<<
${stamp}  9001  9001 F DEBUG   : ${signal}, fault addr --------
`
    this.exited('5 (APP CRASH(NATIVE))')
    this.pid = null
  }

  /** What Android notes when a process ends, newest first. */
  private exited(reason: string): void {
    this.exits.unshift(
      `timestamp=${new Date(this.time).toISOString().replace('T', ' ').slice(0, 23)} pid=${this.pid}\n    reason=${reason} subreason=0 (UNKNOWN) status=0\n    importance=100 description=null state=empty\n`,
    )
  }

  /** One launch request, and the download when the answer offers an update. */
  private async ask(currentUpdateId: string | null): Promise<void> {
    const { app, installed } = this
    if (installed === null) return
    const origin = `http://127.0.0.1:${this.reversed.get(47187)}`
    const events = installed.events.splice(0)
    const response = await fetch(`${origin}/v1/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        appId: app.appId,
        platform: 'android',
        channel: 'torq-sim',
        installId: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff',
        binaryVersion: '2.4.0/45',
        frameworkId: app.frameworkId,
        ...(app.framework === undefined ? {} : { framework: app.framework }),
        currentUpdateId,
        failedUpdateIds: installed.failed,
        events,
      }),
    })
    if (!response.ok) throw new Error(`the server refused the fake app: ${await response.text()}`)
    const answer = (await response.json()) as LaunchResponse
    if (answer.action !== 'update' || this.behaviour === 'silent') return
    this.later(app.downloadMs ?? 200, async () => {
      const bundle = await fetch(new URL(new URL(answer.bundleUrl, origin).pathname, origin))
      await bundle.arrayBuffer()
      installed.staged = (JSON.parse(answer.manifest) as { id: string }).id
      if (app.waitOnLaunch === true) this.runUpdate(installed.staged)
    })
  }

  // ---- adb ---------------------------------------------------------------------------------------------------------

  readonly adb: AdbRunner = async (args) => {
    const answer = (stdout: string | Uint8Array, code = 0, stderr = '') => ({
      code,
      stdout: typeof stdout === 'string' ? new TextEncoder().encode(stdout) : stdout,
      stderr,
    })
    if (args[0] === 'devices') return answer(`List of devices attached\n${this.serial}\tdevice\n`)
    if (args[0] !== '-s' || args[1] !== this.serial) throw new Error(`adb without the serial: ${args.join(' ')}`)
    const rest = args.slice(2)
    this.calls.push(rest.join(' '))
    if (this.calls.length > this.diesAfter) return answer('', 1, `adb: device '${this.serial}' not found\n`)
    const { applicationId } = this.app
    switch (rest[0]) {
      case 'install': {
        if (this.installError !== null)
          return answer('', 1, `adb: failed to install app.apk: Failure [${this.installError}]`)
        this.installs++
        this.installed = { apk: rest.at(-1) as string, staged: null, ran: null, failed: [], events: [] }
        return answer('Success\n')
      }
      case 'uninstall':
        if (this.uninstallFails && this.installs > 0) return answer('', 1, 'Failure [DELETE_FAILED_INTERNAL_ERROR]')
        this.installed = null
        this.pid = null
        return answer('Success\n')
      case 'pull':
        await Bun.write(rest[2] as string, readFileSync(this.installed?.apk as string))
        return answer('')
      case 'reverse':
        if (rest[1] === '--remove') this.reversed.delete(Number(rest[2]?.slice(4)))
        else this.reversed.set(Number(rest[1]?.slice(4)), Number(rest[2]?.slice(4)))
        return answer('')
      case 'exec-out':
        return answer(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
      case 'logcat':
        return answer(this.crashes)
      case 'shell':
        return answer(this.shell(rest[1] as string, applicationId))
    }
    throw new Error(`unexpected adb ${rest.join(' ')}`)
  }

  private shell(command: string, applicationId: string): string {
    if (command.startsWith('getprop')) return `${this.api}\n${this.abi}\n${this.emulator ? '1' : ''}\n`
    if (command.startsWith('input keyevent')) {
      const at = this.time + this.unlocksAfter
      if (Number.isFinite(at)) this.unlockAt = at
      return ''
    }
    if (command.startsWith('pm path')) return this.installed === null ? '' : 'package:/data/app/x/base.apk\n'
    if (command.startsWith('cmd package resolve-activity')) return `priority=0\n${applicationId}/.${LAUNCHER}\n`
    if (command.startsWith('am start')) {
      this.open()
      return 'Starting: Intent\n'
    }
    if (command.startsWith('am force-stop')) {
      if (this.pid !== null && this.installed?.ran != null && this.time < this.windowEndsAt) this.closedInWindow++
      if (this.pid !== null) this.exited('10 (USER REQUESTED)')
      this.pid = null
      return ''
    }
    if (command.startsWith('pidof')) return this.pid === null ? '' : `${this.pid}\n`
    if (command.startsWith('dumpsys activity activities')) {
      if (this.time >= this.unlockAt) this.locked = false
      const top = this.covered ?? `${applicationId}/.${LAUNCHER}`
      return `  topResumedActivity=ActivityRecord{a1 u0 ${top} t9}\n  mKeyguardShowing=${this.locked}\n  mWakefulness=${this.awake ? 'Awake' : 'Asleep'}\n`
    }
    if (command.startsWith('dumpsys activity exit-info'))
      return this.exits.map((record, index) => `  ApplicationExitInfo #${index}:\n    ${record}`).join('')
    if (command.startsWith('settings get')) return `${this.settings.stayAwake ?? 'null'}\n`
    if (command.startsWith('settings delete')) this.settings.stayAwake = null
    if (command.startsWith('settings put')) this.settings.stayAwake = command.split(' ').at(-1) as string
    if (command.startsWith('date')) return '12-22 04:00:00\n'
    return ''
  }
}
