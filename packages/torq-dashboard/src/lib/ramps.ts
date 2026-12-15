import {
  RAMP_GATES,
  RAMP_LIMITS,
  parseDwell,
  parseSteps,
  placeRamp,
  rampCap,
  rampForecast,
  rampSentence,
  type AuditEntry,
  type DashRelease,
  type Ramp,
  type RampGate,
  type RampGateState,
  type RampWarning,
  type ReleaseListItem,
} from 'torq-protocol'
import { copy } from '@/copy'
import { endsAtNextCheck, isCurrent } from '@/lib/ramp-state'
import { clock } from '@/lib/audit'
import { raiseEstimate, type Basis } from '@/lib/estimates'
import { formatRate, releaseName } from '@/lib/format'
import { threeLetterMonth } from '@/lib/time'

/**
 * The view models of ramps (docs/designs/guarded-rollouts.md, section 9): what the Ramp panel shows for a ramp and its
 * release, and what the Set up and Edit dialog works out as the fields change. Everything is a pure function of the
 * ramp, the release and the channel's counts, so a test can read each state without a browser. The maths are the
 * protocol's: the CLI and the server use the same `rampCap`, `rampForecast` and `placeRamp`.
 */

export { endsAtNextCheck, isCurrent, livingRamp, rampTag } from '@/lib/ramp-state'

// ---- The panel ----------------------------------------------------------------------------------------------------

export interface TrackStep {
  percent: number
  mark: 'passed' | 'current' | 'next'
}

export interface GateRow {
  gate: RampGate
  label: string
  state: RampGateState
  /** The gate's numbers in one line, or the quiet "Not checked yet". */
  numbers: string
}

/** What the panel draws. `kind` picks the tint and which parts show. */
export interface PanelModel {
  kind: 'active' | 'held' | 'ending' | 'finished' | 'ended'
  track: { steps: TrackStep[]; text: string } | null
  /** The one sentence: the reason, the hold, the end or "The ramp ends at the next check." */
  sentence: string
  /** The last check's time, for "as of the 14:15 check"; null before the first. */
  checkedAt: string | null
  /** The check's time as the panel says it, `14:15` (UTC). */
  checkedClock: string | null
  gates: GateRow[]
  next: { percent: number; devices: number | null } | null
}

/** `11 Dec, 07:00`: the day and the UTC time, the way an end line says when it happened. */
export function stamp(iso: string): string {
  const day = threeLetterMonth(
    new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(iso)),
  )
  return `${day}, ${clock(iso)}`
}

const percentOf = (ramp: Ramp): number => ramp.steps[ramp.step] ?? ramp.steps[ramp.steps.length - 1] ?? 0

/** The name a person goes by in the rows the page already holds, or null: the console can't look up a bare actor id. */
export function nameOf(
  actor: string | null | undefined,
  entries: readonly AuditEntry[] | undefined,
  me?: { id: string; name: string } | null,
): string | null {
  if (!actor || actor === 'guard') return null
  if (actor === 'admin-token') return 'Admin token'
  const row = entries?.find((e) => e.actor === actor && e.actorName)
  if (row?.actorName) return row.actorName
  if (me && actor === `user:${me.id}`) return me.name
  return actor.startsWith('user:') ? null : actor
}

/**
 * The line of an ended ramp. A ramp that ended `cancelled` was cancelled by a person (the actor of its `ramp.ended`
 * row), or ended by the ramp check when a person unpaused a held release (the actor `guard`, with `by` in the detail).
 */
function endedLine(
  ramp: Ramp,
  release: Pick<DashRelease, 'label' | 'id'>,
  entries: readonly AuditEntry[] | undefined,
  me: { id: string; name: string } | null | undefined,
): string {
  const when = ramp.endedAt ? stamp(ramp.endedAt) : ''
  const name = nameOf(ramp.endedBy, entries, me)
  const words = copy.ramp
  switch (ramp.endReason ?? 'done') {
    case 'done':
      return words.finished(ramp.steps[ramp.steps.length - 1] ?? 100, when)
    case 'cancelled': {
      const row = entries?.find((e) => e.action === 'ramp.ended' && e.actor === 'guard' && e.target === ramp.releaseId)
      return row ? words.cancelledByUnpause(releaseName(release), name) : words.cancelled(name, when)
    }
    case 'stopped':
      return words.stopped(releaseName(release), name)
    case 'replaced':
      return words.replaced(when)
    case 'superseded':
      return words.superseded(when)
  }
}

const rateText = (fraction: number | null): string => (fraction === null ? '—' : formatRate(fraction * 100))

/** The six rows of the gate list, in the protocol's order, each with its mark and its numbers. */
export function gateRows(ramp: Ramp): GateRow[] {
  const d = ramp.detail
  const words = copy.ramp
  return RAMP_GATES.map((gate): GateRow => {
    const state: RampGateState = d?.gates[gate] ?? 'waiting'
    const label = words.gates[gate]
    if (!d) return { gate, label, state, numbers: words.numbers.none }
    let numbers: string
    switch (gate) {
      case 'failure_cap':
        numbers = words.numbers.cap(d.failed, d.capNow, d.capAtDwell)
        break
      case 'failure_rate':
        numbers =
          d.n < d.minSample || d.lower === null
            ? words.numbers.rateWaiting(d.n, d.minSample)
            : words.numbers.rate(rateText(d.lower), rateText(d.threshold))
        break
      case 'regression': {
        const c = d.comparison
        const name = c === null || c.label === null ? 'the previous release' : `v${c.label}`
        numbers =
          c === null
            ? words.numbers.regressionNone
            : c.n === 0 || d.rate === null
              ? words.numbers.regressionTooFew(name)
              : words.numbers.regression(rateText(d.rate), rateText(c.failed / c.n), name)
        break
      }
      case 'dwell':
        numbers = words.numbers.dwell(words.elapsed(d.elapsedMinutes), words.elapsed(d.dwellMinutes))
        break
      case 'sample':
        numbers = words.numbers.sample(d.n, d.minSample)
        break
      case 'rate_high':
        numbers =
          d.rate === null ? words.numbers.pointNone : words.numbers.point(rateText(d.rate), rateText(d.threshold))
        break
    }
    return { gate, label, state, numbers }
  })
}

/** The step track: the passed steps, the current one, the rest. A finished ramp has passed them all. */
function trackOf(ramp: Ramp): { steps: TrackStep[]; text: string } {
  const done = ramp.state === 'done'
  return {
    steps: ramp.steps.map((percent, i) => ({
      percent,
      mark: done || i < ramp.step ? 'passed' : i === ramp.step ? 'current' : 'next',
    })),
    text: copy.ramp.stepOf(ramp.step + 1, ramp.steps.length),
  }
}

/**
 * What the Ramp panel shows. `basis` gives the next step's device estimate (the Raise dialog's: the channel's active
 * devices times the share added); `entries` are audit rows that name who ended a ramp: the release's `ramp.ended` row and its newest others.
 */
export function panelModel(input: {
  ramp: Ramp
  release: Pick<DashRelease, 'id' | 'label' | 'enabled' | 'paused' | 'rolloutPercent'>
  basis: Basis | null
  entries?: readonly AuditEntry[]
  me?: { id: string; name: string } | null
}): PanelModel {
  const { ramp, release, basis, entries, me } = input
  const labels = { release: release.label ?? null }
  if (!isCurrent(ramp)) {
    const finished = ramp.state === 'done'
    return {
      kind: finished ? 'finished' : 'ended',
      track: null,
      sentence: endedLine(ramp, release, entries, me),
      checkedAt: null,
      checkedClock: null,
      gates: [],
      next: null,
    }
  }
  const track = trackOf(ramp)
  if (endsAtNextCheck(ramp, release)) {
    return {
      kind: 'ending',
      track,
      sentence: copy.ramp.pendingEnd,
      checkedAt: null,
      checkedClock: null,
      gates: [],
      next: null,
    }
  }
  const held = ramp.state === 'held'
  const nextPercent = ramp.steps[ramp.step + 1] ?? null
  const estimate =
    basis && nextPercent !== null
      ? raiseEstimate(basis, Math.max(release.rolloutPercent, percentOf(ramp)), nextPercent)
      : null
  return {
    kind: held ? 'held' : 'active',
    track,
    sentence: rampSentence(ramp, labels),
    checkedAt: ramp.checkedAt,
    checkedClock: ramp.checkedAt ? clock(ramp.checkedAt) : null,
    gates: gateRows(ramp),
    next: held || nextPercent === null ? null : { percent: nextPercent, devices: estimate?.n ?? null },
  }
}

// ---- The Set up and Edit dialog -------------------------------------------------------------------------------------

/** Plans the Steps field offers as chips, like the Raise presets. */
export const STEP_PLANS: readonly number[][] = [
  [1, 5, 25, 100],
  [5, 25, 100],
  [10, 50, 100],
]

/** The dwell chips, in hours. A custom number of hours goes in the field beside them. */
export const DWELL_PRESETS = [1, 2, 6, 12, 24] as const

/** `1, 5, 25, 100`, the way the field shows a plan. */
export const stepsText = (steps: readonly number[]): string => steps.join(', ')

/** A whole number of hours, as the dialog's Dwell field reads it. Null when it is not one. */
export function parseHours(text: string): number | null {
  return /^\d+$/.test(text.trim()) ? Number(text.trim()) : null
}

export interface FormInput {
  stepsText: string
  /** Hours, as typed. */
  dwellText: string
  /** Minimum launches, as typed; empty means the checks' own setting. */
  minText: string
}

export interface Problems {
  steps: string | null
  dwell: string | null
  minSample: string | null
}

/** The device count the failure caps and the forecast are worked out from. */
export interface Reference {
  devices: number
  /** The failure-rate threshold, a fraction. */
  threshold: number
  /** The minimum launches a new ramp starts with. */
  minSample: number
}

export interface FormModel {
  problems: Problems
  /** Steps, dwell and minimum are all valid, and the last step is above the release's percent. */
  valid: boolean
  steps: number[] | null
  dwellMinutes: number | null
  minSample: number | null
  /** The cap at the end of each step's dwell; empty while the fields have problems. */
  caps: { percent: number; cap: number }[]
  warnings: RampWarning[]
  /** Where the ramp will stand (R8): the percent the release is raised to now, and the step that is current. */
  placement: { step: number; percent: number; raiseTo: number | null } | null
  /** The device estimate of that raise. */
  raise: { to: number; devices: number | null } | null
}

/**
 * The Set up and Edit dialog's reading of its fields. The steps, the dwell and the minimum are checked by the same
 * functions the CLI and the server use, so the dialog refuses what they would refuse, and the caps, the stall forecast
 * and the placement are the protocol's own (`rampCap`, `rampForecast`, `placeRamp`). `ever` is whether any device has
 * run the release: the first step of one nobody has run counts from 0, as the server's `place` does.
 */
export function formModel(input: {
  fields: FormInput
  release: Pick<ReleaseListItem, 'rolloutPercent' | 'everRun'>
  reference: Reference
  basis: Basis | null
}): FormModel {
  const { fields, release, reference, basis } = input
  const problems: Problems = { steps: null, dwell: null, minSample: null }

  const parsed = parseSteps(fields.stepsText.replace(/\s+/g, ''))
  let steps: number[] | null = null
  if (!parsed.ok) problems.steps = fields.stepsText.trim() === '' ? null : parsed.message
  else if ((parsed.steps[parsed.steps.length - 1] as number) <= release.rolloutPercent) {
    problems.steps = copy.ramp.setup.lastStep(release.rolloutPercent)
  } else steps = parsed.steps

  const hours = parseHours(fields.dwellText)
  const dwell = hours === null ? null : parseDwell(`${hours}h`)
  let dwellMinutes: number | null = null
  if (dwell?.ok) dwellMinutes = dwell.minutes
  else if (fields.dwellText.trim() !== '') problems.dwell = copy.ramp.setup.dwellHours

  let minSample: number | null = reference.minSample
  if (fields.minText.trim() !== '') {
    const n = parseHours(fields.minText)
    if (n === null || n < RAMP_LIMITS.minLaunches || n > RAMP_LIMITS.maxLaunches) {
      problems.minSample = copy.ramp.setup.minSample
      minSample = null
    } else minSample = n
  }

  const valid = steps !== null && dwellMinutes !== null && minSample !== null
  if (!valid || steps === null || dwellMinutes === null || minSample === null) {
    return {
      problems,
      valid: false,
      steps,
      dwellMinutes,
      minSample,
      caps: [],
      warnings: [],
      placement: null,
      raise: null,
    }
  }

  const { step, raiseTo } = placeRamp({ steps, percent: release.rolloutPercent })
  // R8: the first step of a release nobody has run counts from 0, because the publish added those devices.
  const startPercent = raiseTo !== null || release.everRun ? release.rolloutPercent : 0
  const caps = steps.map((percent, i) => ({
    percent,
    cap: rampCap({
      referenceDevices: reference.devices,
      fromPercent: i === 0 ? startPercent : (steps[i - 1] as number),
      percent,
      threshold: reference.threshold,
      elapsedMinutes: dwellMinutes,
    }),
  }))
  const warnings = rampForecast({
    steps,
    startPercent,
    dwellMinutes,
    minSample,
    referenceDevices: reference.devices,
  })
  const to = raiseTo
  return {
    problems,
    valid: true,
    steps,
    dwellMinutes,
    minSample,
    caps,
    warnings,
    placement: { step, percent: steps[step] as number, raiseTo },
    raise: to === null ? null : { to, devices: basis ? raiseEstimate(basis, release.rolloutPercent, to).n : null },
  }
}

/**
 * `A` before the server has frozen it: the active devices on the release's framework id on the latest complete day,
 * summed over its enabled releases; on a new framework id the channel's total stands in (section 2). The server's own
 * number is what the ramp keeps, so this is the dialog's estimate.
 */
export function referenceDevices(basis: Basis, release: Pick<ReleaseListItem, 'frameworkId'>): number {
  const onFramework = basis.releases
    .filter((r) => r.enabled && r.frameworkId === release.frameworkId)
    .reduce((sum, r) => sum + Math.round(((r.summary.adoptionPercent ?? 0) / 100) * basis.total), 0)
  return onFramework > 0 ? onFramework : basis.total
}

/** The request body of a start or an edit, from a valid form. The minimum is left out when the field is empty. */
export function requestOf(
  model: FormModel,
  fields: FormInput,
  replace: boolean,
): { steps: number[]; dwellMinutes: number; minSample?: number; replace?: boolean } | null {
  if (!model.valid || model.steps === null || model.dwellMinutes === null) return null
  return {
    steps: model.steps,
    dwellMinutes: model.dwellMinutes,
    ...(fields.minText.trim() === '' || model.minSample === null ? {} : { minSample: model.minSample }),
    ...(replace ? { replace: true } : {}),
  }
}

/** The dialog's starting fields: the ramp's own on an edit, the defaults on a start. */
export function initialFields(ramp: Ramp | null): FormInput {
  if (ramp) {
    return {
      stepsText: stepsText(ramp.steps),
      dwellText: String(Math.round(ramp.dwellMinutes / 60)),
      minText: String(ramp.minSample),
    }
  }
  return {
    stepsText: stepsText(STEP_PLANS[0] as number[]),
    dwellText: String(RAMP_LIMITS.defaultDwellMinutes / 60),
    minText: '',
  }
}
