// The app's own lines of Android's log, written while a check runs (docs/designs/simulators.md, "Evidence"). Other apps'
// lines are left out, and secrets are masked before a line reaches the disk.
import { createWriteStream } from 'node:fs'
import { createMasker } from '../ship/redact'

/** One line of `logcat -v threadtime,uid`. The uid is a number, or a short name such as `root`. */
const LINE = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+) +(\w+):? *(\d+) +(\d+) ([VDIWEFS]) (.*)$/

/** The arguments that make Android print each line with the uid that wrote it, from `since` on. */
export const logcatArgs = (since: string): string[] => ['logcat', '-v', 'threadtime,uid', '-T', since]

/** The line without the uid when this app wrote it, else null. */
export function appLine(line: string, uid: number): string | null {
  const match = LINE.exec(line)
  if (match === null || Number(match[2]) !== uid) return null
  const [, time, , pid, tid, level, message] = match as unknown as string[]
  return `${time} ${pid} ${tid} ${level} ${message}`
}

/** The uid Android gave the app, from `dumpsys package <id>` or `cmd package list packages -U <id>`. */
export function readUid(answer: string, applicationId: string): number | null {
  for (const line of answer.split('\n')) {
    const match = /^package:(\S+) uid:(\d+)/.exec(line.trim())
    if (match?.[1] === applicationId) return Number(match[2])
  }
  return null
}

/** An error as React Native and NitroUI log it: `E ReactNativeJS: { [Error: no price for the cart]`. */
const JS_ERROR =
  /^\S+ \S+ (\d+) \d+ E (?:ReactNativeJS|NitroUI|unknown:ReactNative) *: .*?((?<!\w)(?:[A-Z]\w*)?Error: .*)$/
const ERROR_LENGTH = 200

/** The JavaScript error in one line of the app's log, with the process that wrote it. */
export function jsErrorOf(line: string): { pid: number; text: string } | null {
  const match = JS_ERROR.exec(line)
  if (match === null) return null
  // NitroUI and React Native each put a name of their own in front, and React Native closes a bracket.
  const text = (match[2] as string).replace(/^Error: (?=[A-Z]\w*Error: |Error: )/, '').replace(/[\]},\s]+$/, '')
  return { pid: Number(match[1]), text: text.length > ERROR_LENGTH ? `${text.slice(0, ERROR_LENGTH)}…` : text }
}

/** Nobody reads more of a log than this, and an app that logs in a loop must not fill the disk. */
const MAX_BYTES = 20 * 1024 * 1024

export interface AppLog {
  /** Takes what `logcat` printed, in pieces of any size. The uid changes with each install. */
  feed(text: string, uid: number): void
  /** The last lines, for the report. */
  tail: string[]
  close(): Promise<void>
}

const TAIL = 400

/** Writes the app's lines to `file`. `secrets` are values this run knows. `onLine` sees each line, masked. */
export function openAppLog(
  file: string,
  secrets: string[] = [],
  onLine: (line: string) => void = () => undefined,
): AppLog {
  const masker = createMasker({}, () => undefined, { strict: true })
  for (const secret of secrets) masker.add(secret)
  const out = createWriteStream(file, { mode: 0o600 })
  let failed = false
  // A full disk ends the log, not the check.
  out.on('error', () => (failed = true))
  const tail: string[] = []
  let rest = ''
  let bytes = 0
  return {
    tail,
    feed(text, uid) {
      const lines = (rest + text).split('\n')
      rest = lines.pop() as string
      for (const raw of lines) {
        const line = appLine(raw.replace(/\r$/, ''), uid)
        if (line === null || failed || bytes > MAX_BYTES) continue
        const masked = masker.mask(line)
        onLine(masked)
        bytes += Buffer.byteLength(masked) + 1
        out.write(bytes > MAX_BYTES ? 'The log is longer than 20 MB. The rest was left out.\n' : `${masked}\n`)
        tail.push(masked)
        if (tail.length > TAIL) tail.shift()
      }
    },
    close: () =>
      new Promise((done) => {
        if (failed) return done()
        out.on('error', () => done())
        out.end(() => done())
      }),
  }
}

/** A crash record as it goes to `crash.txt` and the report. */
export function maskCrash(record: string, secrets: string[] = []): string {
  const masker = createMasker({}, () => undefined, { strict: true })
  for (const secret of secrets) masker.add(secret)
  return masker.mask(record)
}
