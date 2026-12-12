// Ramps (guarded-rollouts.md): the types, limits and maths the CLI, the console and the console Worker share. Only
// those three import this; the device Worker must not, so it stays at its size.
import type { DashRelease } from './console'
import type { Platform } from './manifest'
import { compareReleases, type CompareResult, type FailureCounts } from './metrics'

/** Section 1's `state`: a current ramp is `active` or `held`. */
export type RampState = 'active' | 'held' | 'done' | 'ended'

/** Why a ramp did not move, or what it did: six gates, plus `new`, `paused` and the note `moved` (section 3). */
export type RampReason =
  'new' | 'dwell' | 'sample' | 'rate_high' | 'regression' | 'paused' | 'failure_cap' | 'failure_rate' | 'moved'

export type RampEndReason = 'done' | 'cancelled' | 'replaced' | 'superseded' | 'stopped'

/** The six gates, in the order the ramp check tests them. */
export const RAMP_GATES = ['failure_cap', 'failure_rate', 'regression', 'dwell', 'sample', 'rate_high'] as const
export type RampGate = (typeof RAMP_GATES)[number]

/** A failed gate holds the ramp (the first two) or a waiting one makes it wait (the other four). */
export type RampGateState = 'passed' | 'waiting' | 'failed'
export type RampGates = Record<RampGate, RampGateState>

/** The numbers of the last evaluation: every gate, not only the first that failed. */
export interface RampDetail {
  /** Launches on the step: `applied + failed`. */
  n: number
  applied: number
  failed: number
  /** `failed / n` and its Wilson 95% interval; null when `n` is 0. */
  rate: number | null
  lower: number | null
  upper: number | null
  threshold: number
  minSample: number
  elapsedMinutes: number
  dwellMinutes: number
  /** The failure cap now, and at the dwell's end. */
  capNow: number
  capAtDwell: number
  /** The comparison release and its verdict; null with none. */
  comparison: {
    releaseId: string
    label: number | null
    n: number
    failed: number
    verdict: CompareResult['verdict']
    points: number | null
  } | null
  gates: RampGates
}

export interface Ramp {
  releaseId: string
  appId: string
  platform: Platform
  channel: string
  frameworkId: string
  steps: number[]
  /** Index of the current step, from 0. */
  step: number
  dwellMinutes: number
  /** A fraction: 0.05 is 5%. */
  threshold: number
  minSample: number
  referenceDevices: number
  state: RampState
  stepStartedAt: string
  /** The release's percent before the current step. */
  stepFrom: number
  reason: RampReason | null
  detail: RampDetail | null
  checkedAt: string | null
  endReason: RampEndReason | null
  createdBy: string
  createdAt: string
  endedBy: string | null
  endedAt: string | null
}

/** A step the forecast expects to stall (section 2, "The stall forecast"). */
export interface RampWarning {
  /** The step's number from 1, as people say it. */
  step: number
  percent: number
  /** Launches expected within `withinMinutes` (three dwells). */
  expectedLaunches: number
  minSample: number
  withinMinutes: number
  /** The step is at the release's own percent. */
  addsNoDevices: boolean
  /** The step expects fewer than 5 launches within one dwell, so the failure cap can't act before it may move on. */
  capTooLate: boolean
}

/** `PUT /v1/dash/releases/:id/ramp`. On an edit the fields left out keep the ramp's values. */
export interface PutRampRequest {
  steps: number[]
  dwellMinutes?: number
  minSample?: number
  /** A start only: end the other current ramp for this framework id. */
  replace?: boolean
}

export interface PutRampResponse {
  release: DashRelease
  ramp: Ramp
  /** The release whose ramp this ended, or null. */
  replaced: { releaseId: string; label: number | null } | null
  warnings: RampWarning[]
}

export interface CancelRampResponse {
  ramp: Ramp
}

export interface ResumeRampResponse {
  release: DashRelease
  ramp: Ramp
}

/** `GET /v1/dash/ramps`: the current ramps on the channel, and the ramps of the listed releases. */
export interface RampsResponse {
  current: Ramp[]
  ramps: Ramp[]
}

/** R18. Dwell is in minutes and the minimum in launches, the units the API uses. */
export const RAMP_LIMITS = {
  minSteps: 2,
  maxSteps: 10,
  minPercent: 1,
  maxPercent: 100,
  minDwellMinutes: 60,
  maxDwellMinutes: 7 * 24 * 60,
  defaultDwellMinutes: 24 * 60,
  /** The checks' own floor, `MIN_SAMPLE`. */
  minLaunches: 20,
  maxLaunches: 1_000_000,
} as const

/** R12: the cap is this many times the threshold of the launches expected so far. */
export const RAMP_CAP_FACTOR = 3
/** R12: the cap never goes below this many failed launches. */
export const RAMP_CAP_FLOOR = 5
/** R23: the regression gate needs the rates to differ by at least this many percentage points. */
export const REGRESSION_GAP_POINTS = 1
/** R15: a ramp still on its step this long after its dwell ended opens a `ramp_waiting` reminder. */
export const RAMP_WAITING_HOURS = 24

const MINUTES_PER_DAY = 24 * 60

export type Parsed<T> = ({ ok: true } & T) | { ok: false; message: string }

/** Steps from `1,5,25,100` (a trailing `%` is allowed) or from numbers. The CLI and the server refuse the same values. */
export function parseSteps(input: string | readonly number[]): Parsed<{ steps: number[] }> {
  let steps: number[]
  if (typeof input === 'string') {
    const parts = input.split(',').map((part) => part.trim().replace(/%$/, ''))
    if (parts.some((part) => !/^\d+(\.\d+)?$/.test(part))) {
      return { ok: false, message: 'Steps must be whole percents separated by commas, such as 1,5,25,100.' }
    }
    steps = parts.map(Number)
  } else {
    steps = [...input]
  }
  if (steps.some((s) => !Number.isInteger(s))) {
    return { ok: false, message: 'Steps must be whole percents, such as 1,5,25,100.' }
  }
  if (steps.some((s) => s < RAMP_LIMITS.minPercent || s > RAMP_LIMITS.maxPercent)) {
    return { ok: false, message: 'Each step must be a whole percent from 1 to 100.' }
  }
  if (steps.length < RAMP_LIMITS.minSteps || steps.length > RAMP_LIMITS.maxSteps) {
    return {
      ok: false,
      message: `A ramp needs ${RAMP_LIMITS.minSteps} to ${RAMP_LIMITS.maxSteps} steps, not ${steps.length}.`,
    }
  }
  for (let i = 1; i < steps.length; i++) {
    if ((steps[i] as number) <= (steps[i - 1] as number)) {
      return { ok: false, message: 'Steps must rise: each one above the one before.' }
    }
  }
  return { ok: true, steps }
}

/** A dwell from `<n>h` or `<n>d`, in minutes. 1 hour to 7 days. */
export function parseDwell(text: string): Parsed<{ minutes: number }> {
  const match = /^(\d+)([hd])$/.exec(text.trim())
  if (!match) return { ok: false, message: 'Use whole hours, such as 2h, or days, such as 2d.' }
  const minutes = Number(match[1]) * (match[2] === 'd' ? MINUTES_PER_DAY : 60)
  if (minutes < RAMP_LIMITS.minDwellMinutes || minutes > RAMP_LIMITS.maxDwellMinutes) {
    return { ok: false, message: 'The dwell must be from 1h to 7d (168h).' }
  }
  return { ok: true, minutes }
}

/** The dwell as `parseDwell` reads it: days when whole, else hours. */
export function formatDwell(minutes: number): string {
  if (minutes % MINUTES_PER_DAY === 0) return `${minutes / MINUTES_PER_DAY}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

/**
 * R8: where a ramp stands for a release at `percent`. Below the first step the release is raised to it. Otherwise the
 * current step is the highest one at or below the percent, and nothing is raised. At or above the last step the last
 * index comes back; the caller decides whether that is `done` or refused.
 */
export function placeRamp(input: { steps: readonly number[]; percent: number }): {
  step: number
  raiseTo: number | null
} {
  const { steps, percent } = input
  const first = steps[0] as number
  if (percent < first) return { step: 0, raiseTo: first }
  let step = 0
  for (let i = 0; i < steps.length; i++) if ((steps[i] as number) <= percent) step = i
  return { step, raiseTo: null }
}

/** Launches a step should have collected after `elapsedMinutes`: the added devices open the app over about a day. */
export function expectedLaunches(input: {
  referenceDevices: number
  fromPercent: number
  percent: number
  elapsedMinutes: number
}): number {
  const added = Math.max(0, input.percent - input.fromPercent)
  const elapsed = Math.min(Math.max(0, input.elapsedMinutes), MINUTES_PER_DAY)
  return (input.referenceDevices * added * elapsed) / (100 * MINUTES_PER_DAY)
}

/** R12: `max(5, ceil(3 x threshold x expected launches))`. The epsilon keeps 40.000000000000007 from becoming 41. */
export function rampCap(input: {
  referenceDevices: number
  fromPercent: number
  percent: number
  threshold: number
  elapsedMinutes: number
}): number {
  const expected = expectedLaunches(input)
  return Math.max(RAMP_CAP_FLOOR, Math.ceil(RAMP_CAP_FACTOR * input.threshold * expected - 1e-9))
}

/**
 * The regression gate: the step against its comparison release with `compareReleases`, and a wait only when the step
 * is `higher` by at least `REGRESSION_GAP_POINTS`. With no comparison release it passes and `result` is null.
 */
export function rampRegression(
  step: FailureCounts,
  comparison: FailureCounts | null,
  minSample: number,
): { result: CompareResult | null; waits: boolean } {
  if (!comparison) return { result: null, waits: false }
  const result = compareReleases(step, comparison, minSample)
  // The epsilon keeps a gap of exactly 1 point from reading 0.9999999999999998.
  const waits = result.verdict === 'higher' && (result.points ?? 0) >= REGRESSION_GAP_POINTS - 1e-9
  return { result, waits }
}

/**
 * The stall forecast for every step before the last. `startPercent` is the release's percent before the ramp, 0 for
 * a new publish. Only the steps that would stall come back.
 */
export function rampForecast(input: {
  steps: readonly number[]
  startPercent: number
  dwellMinutes: number
  minSample: number
  referenceDevices: number
}): RampWarning[] {
  const { steps, startPercent, dwellMinutes, minSample, referenceDevices } = input
  const warnings: RampWarning[] = []
  for (let i = 0; i < steps.length - 1; i++) {
    const percent = steps[i] as number
    const fromPercent = i === 0 ? startPercent : (steps[i - 1] as number)
    const withinMinutes = 3 * dwellMinutes
    const expected = expectedLaunches({ referenceDevices, fromPercent, percent, elapsedMinutes: withinMinutes })
    const oneDwell = expectedLaunches({ referenceDevices, fromPercent, percent, elapsedMinutes: dwellMinutes })
    const addsNoDevices = percent <= fromPercent
    // A step that adds no devices has nothing for the cap to act on, and its own warning says why.
    const capTooLate = !addsNoDevices && oneDwell < RAMP_CAP_FLOOR
    if (addsNoDevices || expected < minSample || capTooLate) {
      warnings.push({
        step: i + 1,
        percent,
        expectedLaunches: expected,
        minSample,
        withinMinutes,
        addsNoDevices,
        capTooLate,
      })
    }
  }
  return warnings
}

/** The names `rampSentence` needs: the release's label, and the display name of who ended the ramp, if known. */
export interface RampLabels {
  release: number | null
  endedBy?: string | null
}

const pct = (fraction: number): string => `${Number((fraction * 100).toFixed(1))}%`
const rate = (fraction: number): string => `${(fraction * 100).toFixed(1)}%`
const count = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

function dwellWords(minutes: number): string {
  if (minutes % MINUTES_PER_DAY === 0) return count(minutes / MINUTES_PER_DAY, 'day', 'days')
  return count(Math.round(minutes / 60), 'hour', 'hours')
}

function clock(iso: string, plusMinutes: number): string {
  return new Date(Date.parse(iso) + plusMinutes * 60_000).toISOString().slice(11, 16)
}

/** One sentence for the ramp's reason (while current) or its end reason (once ended), for the CLI and the console. */
export function rampSentence(ramp: Ramp, labels: RampLabels): string {
  const percent = ramp.steps[ramp.step] ?? ramp.steps[ramp.steps.length - 1] ?? 0
  const release = labels.release === null ? 'the release' : `v${labels.release}`
  const by = labels.endedBy ? ` by ${labels.endedBy}` : ''

  if (ramp.endReason !== null || ramp.state === 'done' || ramp.state === 'ended') {
    switch (ramp.endReason ?? 'done') {
      case 'done':
        return `Finished at ${ramp.steps[ramp.steps.length - 1]}%.`
      case 'cancelled':
        return `Ramp cancelled at ${percent}%${by}.`
      case 'replaced':
        return `Ramp replaced by another ramp for the same framework id${by}.`
      case 'superseded':
        return 'Ramp ended: a newer release reached 100%.'
      case 'stopped':
        return `Ramp ended: ${release} was stopped${by}.`
    }
  }

  const d = ramp.detail
  const paused = ' The release is paused.'
  switch (ramp.reason) {
    case 'new':
      return 'Waiting for the first check, within 15 minutes.'
    case 'dwell':
      return `Waiting until ${clock(ramp.stepStartedAt, ramp.dwellMinutes)}: each step lasts at least ${dwellWords(ramp.dwellMinutes)}.`
    case 'sample':
      return `Waiting for launches: ${d?.n ?? 0} of ${ramp.minSample} on this step.`
    case 'rate_high':
      return `Waiting for the failure rate to fall under ${pct(ramp.threshold)}: ${rate(d?.rate ?? 0)} on this step (${d?.failed ?? 0} of ${d?.n ?? 0}).`
    case 'regression': {
      const c = d?.comparison
      const name = c?.label == null ? 'the previous release' : `v${c.label}`
      const rates = c && c.n > 0 ? ` (${rate(d?.rate ?? 0)} against ${rate(c.failed / c.n)})` : ''
      return `This step fails more often than ${name}${rates}. Waiting until more launches clear it or a person acts: raise by hand or cancel.`
    }
    case 'paused':
      return 'The release is paused. The ramp waits until it is unpaused.'
    case 'failure_cap': {
      const expected = Math.round(
        expectedLaunches({
          referenceDevices: ramp.referenceDevices,
          fromPercent: ramp.stepFrom,
          percent,
          elapsedMinutes: d?.elapsedMinutes ?? 0,
        }),
      )
      const failed = count(d?.failed ?? 0, 'failed launch', 'failed launches')
      return `Held at ${percent}%: ${failed} on this step, three times the threshold of the ${expected.toLocaleString('en-US')} launches expected by now.${paused}`
    }
    case 'failure_rate':
      return `Held at ${percent}%: the failure rate on this step is at least ${rate(d?.lower ?? ramp.threshold)}, above ${pct(ramp.threshold)}.${paused}`
    case 'moved':
      return `Moved to step ${ramp.step + 1} after a raise by hand. The step starts again.`
    default:
      return ramp.state === 'held'
        ? `Held at ${percent}%.${paused}`
        : `On step ${ramp.step + 1} of ${ramp.steps.length}.`
  }
}
