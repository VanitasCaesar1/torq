// What a report shows, beside the result itself (docs/designs/simulators.md, "Evidence").
import type { Mark, Session } from '../host/protocol'
import type { SimResult } from '../types'

export interface ReportVideo {
  /** Its file in the folder of the evidence. */
  name: string
  /** When its first picture was taken, in milliseconds since the check began: the clock of `result.steps`. */
  offsetMs: number
  seconds: number
}

export interface ReportInput {
  result: SimResult
  videos: ReportVideo[]
  /** Android's crash record, masked. */
  crash: string | null
  /** The last lines of the app's log, masked. */
  log: string[]
}

/** What a sim host's report of a whole session shows. */
export interface SessionReportInput {
  session: Session
  /** When it got its slot and when it ended, on the clock of `now`. Marks count from the claim. */
  claimedAt: number
  endedAt: number
  marks: Mark[]
  /** Every video under its name in the evidence (`check/video.mp4`), with `now()` at its first picture. */
  videos: { name: string; startedAt: number; seconds: number }[]
  crash: string | null
  log: string[]
}

const SHOTS: Record<string, string> = {
  baseline: 'As built',
  'after-update': 'With the update',
  'rolled-back': 'After going back',
  hung: 'Hung',
  'not-in-front': 'What was in front',
  dark: 'Dark mode',
  'large-text': 'Large text',
  landscape: 'Landscape',
  offline: 'Offline',
}

/** Every name a check's screenshot can have. */
export const SHOT_NAMES: readonly string[] = Object.keys(SHOTS)

export const shotTitle = (file: string): string => {
  const name = file.replace(/^shots\//, '').replace(/\.png$/, '')
  return SHOTS[name] ?? name
}

export const shotsOf = (result: SimResult): string[] => result.files.filter((file) => file.startsWith('shots/'))

/** `1:05`. */
export function clockTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

const seconds = (ms: number | null): string | null => (ms === null ? null : `${(ms / 1000).toFixed(1)} s`)
const short = (hash: string | null): string | null => hash?.slice(0, 12) ?? null

/** The facts that say what ran on what. Rows without a value are left out. */
export function facts(result: SimResult): [string, string][] {
  const { update, build, sim, timings } = result
  const commit = short(update.commit)
  const rows: [string, string | null][] = [
    ['Update', commit === null ? null : `${commit}${update.dirty ? ' with uncommitted changes' : ''}`],
    ['Update code', short(update.codeSha256)],
    ['Build', `${build.versionName} (${build.versionCode})`],
    ['Build commit', short(build.commit)],
    ['Framework id', build.frameworkId],
    [
      'Ran on',
      sim === null ? null : `${sim.kind === 'phone' ? 'Phone' : 'Emulator'}, Android API ${sim.api}, ${sim.abi}`,
    ],
    ['Emulator start', seconds(timings.bootMs)],
    ['First request', seconds(timings.firstContactMs)],
    ['Download', seconds(timings.downloadMs)],
    ['Healthy after', seconds(timings.healthyMs)],
  ]
  return rows.filter((row): row is [string, string] => row[1] !== null)
}
