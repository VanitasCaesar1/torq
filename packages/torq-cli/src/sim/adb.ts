// What a check does to a sim, over `adb` (docs/designs/simulators.md, "The steps of a check"). One object per serial: the
// serial is on every call, so a second phone or emulator on the machine is never touched.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { CliError } from '../errors'
import { childEnv } from '../ship/env'
import { readUid } from './logs'

export interface AdbResult {
  code: number
  stdout: Uint8Array
  stderr: string
}

/** Runs `adb` with these arguments. A test replaces it. */
export type AdbRunner = (args: string[], timeoutMs: number) => Promise<AdbResult>

/** A process that runs until it is told to stop, such as `adb logcat`. */
export interface Background {
  kill(): void
  exited: Promise<unknown>
}

/** The `adb` a check uses. A test replaces it. */
export interface AdbProgram {
  run: AdbRunner
  /** Starts `adb` with these arguments and leaves it running. `onText` gets what it prints. */
  background: (args: string[], onText?: (text: string) => void) => Background
}

export const adbProgram = (file: string, env: Record<string, string | undefined>): AdbProgram => ({
  run: spawnAdb(file, env),
  background: (args, onText) => {
    const child = Bun.spawn([file, ...args], { env: childEnv(env), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const read = async (): Promise<void> => {
      const decoder = new TextDecoder()
      for await (const chunk of child.stdout) onText?.(decoder.decode(chunk, { stream: true }))
    }
    return { kill: () => child.kill(), exited: Promise.all([child.exited, read()]) }
  },
})

const TIMEOUT_MS = 30_000
const INSTALL_TIMEOUT_MS = 180_000

/** `adb` from the Android SDK the environment names, else from the PATH. */
export function findAdb(env: Record<string, string | undefined>): string {
  for (const home of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT]) {
    if (!home) continue
    const file = join(home, 'platform-tools', 'adb')
    if (existsSync(file)) return file
  }
  return 'adb'
}

export function spawnAdb(file: string, env: Record<string, string | undefined>): AdbRunner {
  return async (args, timeoutMs) => {
    let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
    try {
      child = Bun.spawn([file, ...args], {
        env: childEnv(env),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: timeoutMs,
      })
    } catch {
      throw new CliError(
        `adb was not found. Install Android's platform-tools, or set ANDROID_HOME to the folder of your Android SDK`,
      )
    }
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).bytes(),
      new Response(child.stderr).text(),
    ])
    if (child.signalCode === 'SIGTERM')
      return { code: 1, stdout, stderr: `error: no answer in ${Math.round(timeoutMs / 1000)} seconds` }
    return { code, stdout, stderr }
  }
}

export interface Device {
  serial: string
  /** `device` when it can be used; else `unauthorized`, `offline` and the like. */
  state: string
}

export async function listDevices(run: AdbRunner): Promise<Device[]> {
  const { code, stdout, stderr } = await run(['devices'], TIMEOUT_MS)
  if (code !== 0) throw new CliError(`adb devices failed: ${stderr.trim()}`)
  return text(stdout)
    .split('\n')
    .slice(1)
    .flatMap((line) => {
      // A tab, since the name of a phone on wireless debugging can hold a space.
      const [serial, state] = line.trim().split('\t')
      return serial && state ? [{ serial, state }] : []
    })
}

export interface Front {
  /** The app's screen is the one in front, the display is on and the phone is not locked. */
  yes: boolean
  locked: boolean
  /** What Android names as in front, for the explanation. */
  what: string
}

export interface ExitRecord {
  at: string
  pid: number
  reason: string
  description: string
}

/** What adb itself says when the sim went away. A command that failed on the sim prints nothing like it. */
const GONE = /^(adb: |error: )?(error: )?(device '[^']*' not found|device offline|no devices|closed|no answer in )/m

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

/** Only these reach a shell on the sim, so nothing in them can end a word. */
const APPLICATION_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

/** Android's settings a check may change, each put back when it ends. */
export type SettingName = 'stayAwake' | 'night' | 'fontScale' | 'autoRotate' | 'rotation' | 'airplane'

const SETTINGS: Record<Exclude<SettingName, 'night'>, string> = {
  stayAwake: 'global stay_on_while_plugged_in',
  fontScale: 'system font_scale',
  autoRotate: 'system accelerometer_rotation',
  rotation: 'system user_rotation',
  airplane: 'global airplane_mode_on',
}

export class Adb {
  constructor(
    readonly serial: string,
    private readonly runner: AdbRunner,
  ) {}

  private async run(args: string[], timeoutMs = TIMEOUT_MS): Promise<AdbResult> {
    const result = await this.runner(['-s', this.serial, ...args], timeoutMs)
    if (result.code !== 0 && GONE.test(result.stderr)) throw new SimGone(this.serial, result.stderr.trim())
    return result
  }

  private async ok(args: string[], timeoutMs?: number): Promise<string> {
    const { code, stdout, stderr } = await this.run(args, timeoutMs)
    if (code !== 0)
      throw new CliError(`adb ${args.join(' ')} failed (exit ${code}): ${(stderr || text(stdout)).trim()}`)
    return text(stdout)
  }

  /** A command on the sim. Its own exit code is not looked at: `pidof` and `grep` use it to say "none". */
  private async shell(command: string): Promise<string> {
    return text((await this.run(['shell', command])).stdout)
  }

  async facts(): Promise<{ api: number; abi: string; emulator: boolean }> {
    const lines = (
      await this.shell('getprop ro.build.version.sdk; getprop ro.product.cpu.abi; getprop ro.kernel.qemu')
    ).split('\n')
    return { api: Number(lines[0]), abi: (lines[1] ?? '').trim(), emulator: (lines[2] ?? '').trim() === '1' }
  }

  /** Installs the APK with every permission granted, so no permission pop-up covers the app. */
  async install(apk: string): Promise<void> {
    const { code, stdout, stderr } = await this.run(['install', '-r', '-g', apk], INSTALL_TIMEOUT_MS)
    if (code !== 0) throw new InstallFailed(`${stderr}\n${text(stdout)}`.trim())
  }

  /** Removes the app and its data. Quiet when it is not installed. */
  async uninstall(applicationId: string): Promise<void> {
    if ((await this.installedApk(applicationId)) !== null) await this.ok(['uninstall', applicationId])
  }

  /** The path on the sim of the installed app's base APK, or null. */
  async installedApk(applicationId: string): Promise<string | null> {
    const paths = await this.shell(`pm path ${word(applicationId)}`)
    return /^package:(\S+base\.apk)\s*$/m.exec(paths)?.[1] ?? /^package:(\S+)/m.exec(paths)?.[1] ?? null
  }

  async pull(remote: string, local: string): Promise<void> {
    await this.ok(['pull', remote, local], INSTALL_TIMEOUT_MS)
  }

  /** `127.0.0.1:<port>` on the sim leads to `127.0.0.1:<to>` here. */
  async reverse(port: number, to: number): Promise<void> {
    await this.ok(['reverse', `tcp:${port}`, `tcp:${to}`])
  }

  async unreverse(port: number): Promise<void> {
    await this.run(['reverse', '--remove', `tcp:${port}`])
  }

  /** The activity the app's icon opens, as `<package>/<class>`. */
  async launcher(applicationId: string): Promise<string> {
    const answer = await this.shell(
      `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${word(applicationId)}`,
    )
    const activity = answer.trim().split('\n').at(-1)?.trim() ?? ''
    if (!activity.startsWith(`${applicationId}/`) || !/^[\w.]+\/[\w.$]+$/.test(activity))
      throw new CliError(`${applicationId} has no screen to open: Android found no launcher activity in it`)
    return activity
  }

  async open(activity: string): Promise<void> {
    const answer = await this.ok(['shell', `am start -n '${activity}'`])
    if (/^Error/m.test(answer)) throw new CliError(`Android could not open ${activity}: ${answer.trim()}`)
  }

  async close(applicationId: string): Promise<void> {
    await this.ok(['shell', `am force-stop ${word(applicationId)}`])
  }

  /** The app's main process, or null when it has none. */
  async pid(applicationId: string): Promise<number | null> {
    const pid = Number.parseInt(await this.shell(`pidof ${word(applicationId)}`), 10)
    return Number.isNaN(pid) ? null : pid
  }

  /**
   * Whether the app's screen is in front. JavaScript timers stop while an activity is paused, so what counts is the
   * resumed activity. A window drawn over it, such as the notification shade, does not pause it.
   */
  async inFront(applicationId: string): Promise<Front> {
    return readFront(
      await this.shell(
        `dumpsys activity activities | grep -E 'ResumedActivity|KeyguardShowing='; dumpsys power | grep -m1 'mWakefulness='`,
      ),
      applicationId,
    )
  }

  /** Turns the screen on and asks a phone without a lock code to go past its lock screen. */
  async wake(): Promise<void> {
    await this.shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
  }

  /** One of Android's settings that a check changes. Null when it was never set. */
  async setting(name: SettingName): Promise<string | null> {
    if (name === 'night') return /Night mode: (yes|no|auto)/.exec(await this.shell('cmd uimode night'))?.[1] ?? null
    const value = (await this.shell(`settings get ${SETTINGS[name]}`)).trim()
    return /^\d+(\.\d+)?$/.test(value) ? value : null
  }

  /** Null puts back "never set". */
  async setSetting(name: SettingName, value: string | null): Promise<void> {
    if (value !== null && !/^(yes|no|auto|\d+(\.\d+)?)$/.test(value))
      throw new CliError(`"${value}" is no value of a setting`)
    if (name === 'night') return void (await this.ok(['shell', `cmd uimode night ${value ?? 'no'}`]))
    // The setting alone changes nothing: the connections go down through the service.
    if (name === 'airplane')
      return void (await this.ok(['shell', `cmd connectivity airplane-mode ${value === '1' ? 'enable' : 'disable'}`]))
    await this.ok([
      'shell',
      value === null ? `settings delete ${SETTINGS[name]}` : `settings put ${SETTINGS[name]} ${value}`,
    ])
  }

  /** The number Android gave the app at this install. Its log lines carry it. */
  async uid(applicationId: string): Promise<number | null> {
    return readUid(await this.shell(`cmd package list packages -U ${word(applicationId)}`), applicationId)
  }

  /** Every charger type counts as plugged in, so the screen stays on. */
  static readonly ALWAYS_AWAKE = '15'

  async screencap(): Promise<Uint8Array> {
    const { code, stdout, stderr } = await this.run(['exec-out', 'screencap', '-p'])
    if (code !== 0 || stdout.length === 0) throw new CliError(`no screenshot: ${stderr.trim() || 'it was empty'}`)
    return stdout
  }

  /** The sim's clock, in the form `logcat -T` takes. */
  async clock(): Promise<string> {
    return `${(await this.shell(`date '+%m-%d %H:%M:%S'`)).trim()}.000`
  }

  /** Android's crash records about the app since `clock()`. */
  async crashes(applicationId: string, since: string): Promise<string[]> {
    const { stdout } = await this.run(['logcat', '-b', 'crash', '-d', '-v', 'threadtime', '-T', since])
    return crashesOf(text(stdout), applicationId)
  }

  /** Android 11 and later remember why the app's last processes ended, newest first. Empty on older ones. */
  async exits(applicationId: string): Promise<ExitRecord[]> {
    return readExits(await this.shell(`dumpsys activity exit-info ${word(applicationId)}`))
  }
}

/** The sim stopped answering: the emulator ended, or the cable came out. */
export class SimGone extends CliError {
  constructor(serial: string, detail: string) {
    super(`the sim ${serial} stopped answering: ${detail}`)
  }
}

export class InstallFailed extends CliError {
  constructor(output: string) {
    // Android's own name for it, such as `INSTALL_FAILED_INSUFFICIENT_STORAGE`.
    super(`Android did not install the sim build: ${/INSTALL_[A-Z_]+/.exec(output)?.[0] ?? output}`)
  }
}

function word(applicationId: string): string {
  if (!APPLICATION_ID.test(applicationId)) throw new CliError(`"${applicationId}" is not an Android application id`)
  return applicationId
}

/** Reads the lines `inFront` asks for. */
export function readFront(dump: string, applicationId: string): Front {
  // Android 10 and later name the top one; older ones only have `mResumedActivity` and `ResumedActivity`.
  const resumed =
    /topResumedActivity[=:]\s*(\S.*)/.exec(dump)?.[1] ?? /m?ResumedActivity[=:]\s*(\S.*)/.exec(dump)?.[1] ?? ''
  const component = /\s([\w.]+\/[\w.$]+)/.exec(resumed)?.[1] ?? null
  const locked = /KeyguardShowing=true/.test(dump)
  const awake = /mWakefulness=Awake/.test(dump)
  return {
    yes: awake && !locked && component !== null && component.startsWith(`${applicationId}/`),
    locked,
    what: !awake ? 'the display is off' : locked ? 'the lock screen' : (component ?? 'nothing'),
  }
}

/**
 * The records of a crash buffer that name the app. A Java crash has a line `Process: <app>, PID: <n>`, and a native one
 * `>>> <app> <<<`; the lines of one record share the process that wrote them.
 */
export function crashesOf(buffer: string, applicationId: string): string[] {
  const records: { key: string; lines: string[] }[] = []
  for (const line of buffer.split('\n')) {
    const match = /^\S+ \S+\s+(\d+)\s+\d+ \w (\S+?)\s*: (.*)$/.exec(line)
    if (match === null) continue
    const [, pid, tag, message] = match as unknown as [string, string, string, string]
    const key = `${pid} ${tag}`
    const starts = message.startsWith('FATAL EXCEPTION') || message.startsWith('*** ***')
    const last = records.filter((record) => record.key === key).at(-1)
    if (last === undefined || starts) records.push({ key, lines: [message] })
    else last.lines.push(message)
  }
  const id = applicationId.replaceAll('.', '\\.')
  const names = new RegExp(`^Process: ${id}(:\\w+)?,|>>> ${id}(:\\w+)? <<<`, 'm')
  return records.map((record) => record.lines.join('\n')).filter((record) => names.test(record))
}

/** The line of a crash record that says what happened: the exception, or the signal. */
export function crashSummary(record: string): string {
  const lines = record.split('\n')
  const signal = lines.find((line) => /^signal \d+ \(SIG\w+\)/.test(line))
  if (signal !== undefined) return (/^signal \d+ \(SIG\w+\)/.exec(signal) as RegExpExecArray)[0]
  const process = lines.findIndex((line) => line.startsWith('Process: '))
  return lines[process + 1] ?? (lines[0] as string)
}

/** Reads `dumpsys activity exit-info`. */
export function readExits(dump: string): ExitRecord[] {
  return dump
    .split(/ApplicationExitInfo #\d+:/)
    .slice(1)
    .map((part) => ({
      at: /timestamp=(\S+ \S+)/.exec(part)?.[1] ?? '',
      pid: Number(/\bpid=(\d+)/.exec(part)?.[1] ?? 0),
      reason: /\breason=\d+ \((.*?)\)(?= subreason| status|\n)/.exec(part)?.[1] ?? '',
      description: /\bdescription=(.*?)(?= state=| trace=|\n|$)/.exec(part)?.[1] ?? '',
    }))
}
