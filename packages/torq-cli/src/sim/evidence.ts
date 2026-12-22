// What a check leaves for a person to look at (docs/designs/simulators.md, "Evidence"): the video, the app's log and
// Android's crash records. None of it decides a result, so what goes wrong here is told as a step and nothing more.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SimGone, type Adb, type AdbProgram, type Background } from './adb'
import { jsErrorOf, logcatArgs, maskCrash, openAppLog, type AppLog } from './logs'
import { startRecording, type Recording } from './record'
import type { ReportVideo } from './report/data'

const RECORDER = 'scrcpy-server-v5.1'

/** The screen recorder: beside the bundled CLI, or in the package when run from source. */
export function recorderFile(): string {
  const files = [`./${RECORDER}`, `../../vendor/${RECORDER}`].map((path) =>
    fileURLToPath(new URL(path, import.meta.url)),
  )
  return files.find((file) => existsSync(file)) ?? (files[0] as string)
}

/** Lines `logcat` has printed are a moment on their way. */
const LAST_LINES_MS = 300

export interface EvidenceOptions {
  out: string
  adb: Adb
  program: AdbProgram
  /** The recorder's file, or null for no video. */
  recorder: string | null
  /** The check's clock and the time it began on it. */
  now: () => number
  began: number
  /** Values that must not reach a file. */
  secrets: string[]
  step: (what: string, detail?: string | null) => void
  onLine?: (line: string) => void
}

export interface Collected {
  videos: ReportVideo[]
  /** The crash records of the app, masked. */
  crash: string | null
  log: string[]
  files: string[]
}

interface LoggedError {
  pid: number
  text: string
}

export class Evidence {
  private recording: Recording | null = null
  private log: AppLog | null = null
  private logcat: Background | null = null
  private readonly crashes: string[] = []
  private errors: LoggedError[] = []
  private ending: Promise<Collected> | null = null

  constructor(private readonly options: EvidenceOptions) {}

  async startVideo(): Promise<void> {
    const { adb, program, recorder, out, now, step } = this.options
    if (recorder === null) return
    try {
      this.recording = await startRecording({ serial: adb.serial, adb: program, jar: recorder, folder: out, now })
    } catch (error) {
      step('No video', message(error))
    }
  }

  /** Follows the app's log from now on. Each install gives the app another uid, so each one calls this. */
  async followLog(applicationId: string): Promise<void> {
    const { adb, program, out, secrets, step, onLine } = this.options
    this.logcat?.kill()
    const uid = await adb.uid(applicationId)
    if (uid === null) return step('No log', "Android did not say which lines are the app's")
    const log = (this.log ??= openAppLog(join(out, 'app.log'), secrets, (line) => {
      const error = jsErrorOf(line)
      if (error !== null) this.errors.push(error)
      onLine?.(line)
    }))
    this.logcat = program.background(['-s', adb.serial, ...logcatArgs(await adb.clock())], (text) =>
      log.feed(text, uid),
    )
  }

  addCrashes(records: string[]): void {
    for (const record of records) {
      const masked = maskCrash(record, this.options.secrets)
      if (!this.crashes.includes(masked)) this.crashes.push(masked)
    }
  }

  /** From here on `jsError` answers for what comes. */
  forgetErrors(): void {
    this.errors = []
  }

  /** The last error the app logged, one of a process that ended before `pid` when there is one. */
  jsError(pid: number | null): string | null {
    return (this.errors.filter((error) => error.pid !== pid).at(-1) ?? this.errors.at(-1))?.text ?? null
  }

  /** Ends the video and the log, and says what there is. Asked again, it gives the same answer. */
  finish(): Promise<Collected> {
    return (this.ending ??= this.end())
  }

  private async end(): Promise<Collected> {
    const { began, step } = this.options
    const files: string[] = []
    let videos: ReportVideo[] = []
    const recording = await this.recording?.stop()
    if (recording !== undefined) {
      if (recording.problem !== null) step('The video is not whole', recording.problem)
      videos = recording.files.map(({ name, startedAt, seconds }) => ({ name, offsetMs: startedAt - began, seconds }))
      files.push(...videos.map((video) => video.name))
    }
    if (this.logcat !== null) {
      await Bun.sleep(LAST_LINES_MS)
      this.logcat.kill()
      await this.logcat.exited
    }
    await this.log?.close()
    if (this.log !== null) files.push('app.log')
    return {
      videos,
      crash: this.crashes.length === 0 ? null : this.crashes.join('\n\n'),
      log: this.log?.tail ?? [],
      files,
    }
  }
}

function message(error: unknown): string {
  if (error instanceof SimGone) throw error
  return error instanceof Error ? error.message : String(error)
}
